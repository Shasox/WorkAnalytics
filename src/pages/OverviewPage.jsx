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
  ArrowRight,
  CalendarDays,
  CalendarOff,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  MessageSquare,
  Stethoscope,
  Timer,
  X,
} from 'lucide-react';
import {
  CATEGORY_KEYS,
  CATEGORY_META,
  CHAT_METRICS,
} from '../lib/constants';
import { buildPeriodTrend, useViolationSummary } from '../lib/analytics';
import {
  fmtDate, fmtDateTime, fmtDuration, fmtNum, fmtRange, initials, pct,
} from '../lib/format';
import {
  anchorFromDay, dayFromDate, monthLabelRu, rangeForAnchor,
} from '../lib/chatFilters';
import { averageMpspScopes, buildMpspDetailRows } from '../lib/mpsp';
import WorkEditor from '../components/WorkEditor';
import {
  Card,
  CardHeader,
  ChartLegend,
  ChartTooltip,
  EmptyState,
  PageHeader,
  ProgressBar,
  StatCard,
} from '../components/ui';

const CATEGORY_ICONS = {
  vacation: CalendarDays,
  sick_leave: Stethoscope,
  timeoff: Clock,
  downtime: Timer,
};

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
  iterations: 'Итераций',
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
  iterations: 'Количество итераций',
  escalation: 'Эскалация 2л',
  fg: 'FG',
  csat: 'Оценка',
};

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
    case 'iterations': return `Количество итераций: ${chat?.iterationsCount ?? '—'}${target}`;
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

function problemChatBadge(key, chat) {
  switch (key) {
    case 'solution':
      return { text: fmtClock(chat?.solutionSec), title: `Время решения: ${fmtDuration(chat?.solutionSec)}`, wide: false };
    case 'iteration':
      return { text: fmtClock(chat?.iterationSec), title: `Время итерации: ${fmtDuration(chat?.iterationSec)}`, wide: false };
    case 'reaction':
      return { text: fmtClock(chat?.reactionSec), title: `Время реакции: ${fmtDuration(chat?.reactionSec)}`, wide: false };
    case 'iterations':
      return { text: String(chat?.iterationsCount ?? '—'), title: `Количество итераций: ${chat?.iterationsCount ?? '—'}`, wide: false };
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
  employeeId, employeeName, groupName, indicatorValue, indicatorDetail, periodLabel, onOpenWorks,
}) {
  const [expanded, setExpanded] = useState(false);
  const [savedWork, setSavedWork] = useState(null);
  const chatUrl = chat?.url || (chat?.uuid ? `https://online.saby.ru/consultations/${chat.uuid}` : '');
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
      reason: draft.reason,
      measure: draft.measure,
      links: draft.links,
      attachments: draft.attachments,
    };
    const res = await fetch('/api/works', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let json = null;
    try { json = await res.json(); } catch { /* ignore */ }
    if (!res.ok || !json?.ok || !json?.work) {
      throw new Error(json?.error || `Не удалось сохранить проработку (HTTP ${res.status})`);
    }
    setSavedWork(json.work);
    setExpanded(false);
    return json.work;
  };

  return (
    <div className={`mpsp-drill-item is-chat-item ${expanded ? 'is-expanded' : ''}`}>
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
        </div>
      </div>
      <div className="mpsp-drill-links">
        {chatUrl ? (
          <a href={chatUrl} target="_blank" rel="noopener noreferrer">Открыть чат</a>
        ) : (
          <span className="mpsp-drill-no-link">ссылка на чат не указана</span>
        )}
        <button
          type="button"
          className={`mpsp-work-toggle ${expanded ? 'is-active' : ''}`}
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
        >
          Проработка
        </button>
      </div>
      {savedWork && !expanded ? (
        <div className="mpsp-work-saved">
          <span>Проработка сохранена</span>
          {onOpenWorks ? (
            <button type="button" className="mpsp-work-link-btn" onClick={onOpenWorks}>
              Открыть «Задачи → Проработки»
            </button>
          ) : null}
        </div>
      ) : null}
      {expanded ? (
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
            saveLabel="Сохранить проработку"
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

/** Сохранение проработки в «Задачи → Проработки» (POST /api/works). */
function useMpspWorkSaver(payload) {
  const [expanded, setExpanded] = useState(false);
  const [savedWork, setSavedWork] = useState(null);
  const handleSave = async (draft) => {
    const res = await fetch('/api/works', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...payload,
        reason: draft.reason,
        measure: draft.measure,
        links: draft.links,
        attachments: draft.attachments,
      }),
    });
    let json = null;
    try { json = await res.json(); } catch { /* ignore */ }
    if (!res.ok || !json?.ok || !json?.work) {
      throw new Error(json?.error || `Не удалось сохранить проработку (HTTP ${res.status})`);
    }
    setSavedWork(json.work);
    setExpanded(false);
    return json.work;
  };
  return { expanded, setExpanded, savedWork, handleSave };
}

function MpspWorkToggle({ expanded, onToggle }) {
  return (
    <button
      type="button"
      className={`mpsp-work-toggle ${expanded ? 'is-active' : ''}`}
      onClick={onToggle}
      aria-expanded={expanded}
    >
      Проработка
    </button>
  );
}

function MpspWorkExtras({ meta, expanded, setExpanded, savedWork, handleSave }) {
  return (
    <>
      {savedWork && !expanded ? (
        <div className="mpsp-work-saved">
          <span>Проработка сохранена</span>
          {meta.onOpenWorks ? (
            <button type="button" className="mpsp-work-link-btn" onClick={meta.onOpenWorks}>
              Открыть «Задачи → Проработки»
            </button>
          ) : null}
        </div>
      ) : null}
      {expanded ? (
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
            saveLabel="Сохранить проработку"
          />
        </div>
      ) : null}
    </>
  );
}

/** Проблемный аудит FG с кнопкой «Проработка» (Задачи → Проработки). */
function FgAuditWorkItem({ audit, meta }) {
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
  });
  return (
    <div className={`mpsp-drill-item is-work-item ${expanded ? 'is-expanded' : ''}`}>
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
          <a href={audit.chatUrl} target="_blank" rel="noopener noreferrer">
            Открыть чат
          </a>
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
        <MpspWorkToggle expanded={expanded} onToggle={() => setExpanded((prev) => !prev)} />
      </div>
      <MpspWorkExtras
        meta={meta}
        expanded={expanded}
        setExpanded={setExpanded}
        savedWork={savedWork}
        handleSave={handleSave}
      />
    </div>
  );
}

/** Низкая оценка CSAT (1–4) по дню с кнопкой «Проработка». */
function CsatRatingWorkItem({ item, meta, csatThreshold }) {
  const itemChats = Array.isArray(item.chats) ? item.chats : [];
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
  });
  return (
    <div className={`mpsp-drill-item is-work-item ${expanded ? 'is-expanded' : ''}`}>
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
          <a
            key={chat.uuid || `${item.date}-${item.rating}-${chatIndex}`}
            href={chat.url}
            target="_blank"
            rel="noopener noreferrer"
            title={chat.comment ? `Комментарий клиента: ${chat.comment}` : chat.url}
          >
            {itemChats.length > 1 ? `Чат ${chatIndex + 1}` : 'Открыть чат'}
          </a>
        ) : null))}
        <MpspWorkToggle expanded={expanded} onToggle={() => setExpanded((prev) => !prev)} />
      </div>
      <MpspWorkExtras
        meta={meta}
        expanded={expanded}
        setExpanded={setExpanded}
        savedWork={savedWork}
        handleSave={handleSave}
      />
    </div>
  );
}

/** Подтверждённый негатив CSAT с кнопкой «Проработка». */
function CsatNegativeWorkItem({ meta, negatives }) {
  const metricText = `Подтверждённый негатив — снижение CSAT на 1 · негативов: ${fmtMpspKpiValue(negatives)}`;
  const { expanded, setExpanded, savedWork, handleSave } = useMpspWorkSaver({
    ...workBasePayload(meta),
    metricText,
    chat: {},
    contextLinks: [],
  });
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
        <MpspWorkToggle expanded={expanded} onToggle={() => setExpanded((prev) => !prev)} />
      </div>
      <MpspWorkExtras
        meta={meta}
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
  onNavigate = null, onClose,
}) {
  useEffect(() => {
    if (!drill) return undefined;
    const onKey = (event) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drill, onClose]);

  if (!drill) return null;
  const isFg = drill.kind === 'fg';
  const isCsat = drill.kind === 'csat';
  const isChat = !isFg && !isCsat;
  const indicatorKey = drill.kind;
  const chatIndicatorKey = isChat ? drill.kind : null;
  const chatIndicatorTitle = indicatorDef?.title || indicator?.title || indicatorKey || '';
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
    onOpenWorks: onNavigate ? () => onNavigate('works', { indicator: indicatorKey }) : null,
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
  const lowChatsTotal = lowRatings.reduce((sum, item) => sum + (Number(item.count) || 0), 0);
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
                    onOpenWorks={onNavigate ? () => onNavigate('works', { indicator: chatIndicatorKey }) : null}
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
                <div className="mpsp-drill-caption">
                  Оценки ниже цели (оценка ≤ 4 при цели CSAT ≥ {fmtMpspKpiValue(csatThreshold)}): чатов — {lowChatsTotal}
                  {negatives > 0 ? ` · подтверждённых негативов: ${fmtMpspKpiValue(negatives)}` : ''}
                </div>
                <div className="mpsp-drill-list">
                  {lowRatings.map((item, index) => (
                    <CsatRatingWorkItem
                      key={`${item.rating}-${item.date}-${index}`}
                      item={item}
                      meta={workMeta}
                      csatThreshold={csatThreshold}
                    />
                  ))}
                  {negatives > 0 ? (
                    <CsatNegativeWorkItem meta={workMeta} negatives={negatives} />
                  ) : null}
                </div>
              </>
            ) : (
              <div className="mpsp-detail-empty">
                Низкие оценки CSAT по этому сотруднику не загружены в KPI-снимок (нет оценок 1–4
                и подтверждённых негативов в KPI-схеме Saby).
              </div>
            )}
            <p className="mpsp-drill-note">
              Ссылки на чаты с оценками 1–4 подгружаются из Saby («Оценки консультаций», тот же
              список чатов, что открывает отчёт) за даты, где KPI-схема показывает низкие оценки.
              Регламент CSAT: каждый подтверждённый негатив снижает оценку клиента на 1 балл из 5.
            </p>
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

function pad2(n) {
  return String(n).padStart(2, '0');
}

function monthOfDay(day) {
  const text = String(day || '');
  if (/^\d{4}-\d{2}/.test(text)) return text.slice(0, 7);
  return new Date().toISOString().slice(0, 7);
}

function shiftMonth(ym, delta) {
  const [year, month] = String(ym).split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1 + delta, 1));
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}`;
}

function buildMonthCells(ym) {
  const [year, month] = String(ym).split('-').map(Number);
  if (!year || !month) return [];
  const first = new Date(Date.UTC(year, month - 1, 1));
  const offset = (first.getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const cells = [];
  for (let i = 0; i < offset; i += 1) cells.push({ key: `e${i}`, empty: true });
  for (let d = 1; d <= daysInMonth; d += 1) {
    const day = dayFromDate(new Date(Date.UTC(year, month - 1, d)));
    cells.push({ key: day, day, num: d });
  }
  let tail = 0;
  while (cells.length % 7 !== 0) {
    cells.push({ key: `t${tail}`, empty: true });
    tail += 1;
  }
  return cells;
}

function formatMpspPeriodLabel(startDay, endDay) {
  if (!startDay) return '—';
  const end = endDay || startDay;
  return startDay === end ? fmtDate(startDay) : fmtRange(startDay, end);
}

const MPSP_COVERAGE_LABELS = {
  none: 'данных нет',
  partial: 'данные менее чем за полдня',
  night_gap: 'нет данных за ночной промежуток 20–24, 0–8',
  full: 'данные за весь день',
};

function coverageStatusOf(days, day) {
  const snap = days?.[day];
  if (!snap) return 'none';
  const status = snap.coverage?.status;
  if (status === 'none') return 'none';
  if (status === 'partial' || status === 'night_gap' || status === 'full') return status;
  return 'full';
}

function MpspPeriodPicker({ days, latestDay, value, onChange }) {
  const [open, setOpen] = useState(false);
  const [viewMonth, setViewMonth] = useState(() => monthOfDay(value?.end || value?.start || latestDay));
  const [draftStart, setDraftStart] = useState(null);
  const wrapRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target)) {
        setOpen(false);
        setDraftStart(null);
      }
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        setOpen(false);
        setDraftStart(null);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown, { passive: true });
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const startDay = value?.start || latestDay || null;
  const endDay = value?.end || startDay;
  const rangeFrom = startDay && endDay && startDay <= endDay ? startDay : endDay;
  const rangeTo = startDay && endDay && startDay <= endDay ? endDay : startDay;
  const label = startDay ? formatMpspPeriodLabel(rangeFrom, rangeTo) : 'Выберите период';

  const toggleOpen = () => {
    if (!open) {
      setViewMonth(monthOfDay(rangeTo || latestDay));
      setDraftStart(null);
    }
    setOpen((prev) => !prev);
  };

  const applyRange = (a, b) => {
    const start = a <= b ? a : b;
    const end = a <= b ? b : a;
    onChange({ start, end });
  };

  const handleDayClick = (day) => {
    if (!draftStart) {
      setDraftStart(day);
      applyRange(day, day);
      return;
    }
    applyRange(draftStart, day);
    setDraftStart(null);
    setOpen(false);
  };

  const handlePreset = (kind) => {
    const anchor = rangeTo || latestDay || new Date().toISOString().slice(0, 10);
    if (kind === 'day') {
      const target = latestDay || anchor;
      onChange({ start: target, end: target });
      setViewMonth(monthOfDay(target));
    } else {
      const anchorKey = anchorFromDay(kind, anchor);
      const range = rangeForAnchor(kind, anchorKey);
      if (range) {
        onChange({ start: range.start, end: range.end });
        setViewMonth(monthOfDay(range.start));
      }
    }
    setDraftStart(null);
    setOpen(false);
  };

  const cells = buildMonthCells(viewMonth);
  return (
    <div className="mpsp-period-picker" ref={wrapRef}>
      <span className="select-label">Период</span>
      <button
        type="button"
        className={`mpsp-period-btn ${open ? 'is-open' : ''}`}
        onClick={toggleOpen}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <CalendarDays size={14} />
        <span className="mpsp-period-btn-label">{label}</span>
        <ChevronDown size={14} className="mpsp-period-btn-chevron" />
      </button>

      {open ? (
        <div className="mpsp-period-pop" role="dialog" aria-label="Выбор периода МПСП">
          <div className="mpsp-cal-presets">
            <button type="button" onClick={() => handlePreset('day')} title="Последний закрытый день">День</button>
            <button type="button" onClick={() => handlePreset('week')} title="Неделя с выбранным днём (пн–вс)">Неделя</button>
            <button type="button" onClick={() => handlePreset('month')} title="Месяц выбранного дня">Месяц</button>
          </div>

          <div className="mpsp-cal-nav">
            <button
              type="button"
              className="mpsp-cal-nav-btn"
              onClick={() => setViewMonth((m) => shiftMonth(m, -1))}
              aria-label="Предыдущий месяц"
            >
              <ChevronLeft size={15} />
            </button>
            <span className="mpsp-cal-month">{monthLabelRu(viewMonth)}</span>
            <button
              type="button"
              className="mpsp-cal-nav-btn"
              onClick={() => setViewMonth((m) => shiftMonth(m, 1))}
              aria-label="Следующий месяц"
            >
              <ChevronRight size={15} />
            </button>
          </div>

          <div className="mpsp-cal-weekdays">
            {['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map((weekday) => (
              <span key={weekday}>{weekday}</span>
            ))}
          </div>

          <div className="mpsp-cal-grid">
            {cells.map((cell) => {
              if (cell.empty) return <span key={cell.key} className="mpsp-cal-day is-empty" aria-hidden="true" />;
              const status = coverageStatusOf(days, cell.day);
              const statusClass = status === 'none'
                ? 'has-none'
                : status === 'partial'
                  ? 'has-partial'
                  : status === 'night_gap'
                    ? 'has-night'
                    : '';
              const isEdge = cell.day === rangeFrom || cell.day === rangeTo;
              const isInRange = Boolean(rangeFrom && rangeTo && cell.day > rangeFrom && cell.day < rangeTo);
              return (
                <button
                  key={cell.key}
                  type="button"
                  className={`mpsp-cal-day ${statusClass} ${isEdge ? 'is-edge' : ''} ${isInRange ? 'in-range' : ''}`}
                  onClick={() => handleDayClick(cell.day)}
                  title={`${fmtDate(cell.day)} — ${MPSP_COVERAGE_LABELS[status]}`}
                  aria-pressed={Boolean(isEdge || isInRange)}
                >
                  <span>{cell.num}</span>
                  {statusClass ? (
                    <i className={`mpsp-cal-mark ${statusClass}`} aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
          </div>

          <div className="mpsp-cal-legend">
            <span><i className="mpsp-cal-dot has-none" />нет данных</span>
            <span><i className="mpsp-cal-dot has-partial" />меньше полдня</span>
            <span><i className="mpsp-cal-dot has-night" />нет ночных данных 20–24, 0–8</span>
            <span><i className="mpsp-cal-dot is-full" />данные за весь день</span>
          </div>
          <div className="mpsp-cal-hint">
            Первый клик — начало периода, второй — конец. Дни без снимков МПСП в среднем не учитываются.
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default function OverviewPage({ dataset, onNavigate }) {
  const periods = dataset.violations.periods || [];
  const [periodKey, setPeriodKey] = useState(periods.at(-1)?.key || '');
  const [groupKey, setGroupKey] = useState('');
  const [lineKey, setLineKey] = useState(
    () => dataset.chats.line?.folder || dataset.chats.line?.key || dataset.chats.lines?.[0]?.folder || 'channel,334073',
  );
  const [mpspPeriod, setMpspPeriod] = useState(null);
  const [mpspDetailAll, setMpspDetailAll] = useState(false);
  const [mpspDetailIndicator, setMpspDetailIndicator] = useState(null);
  const [mpspDrill, setMpspDrill] = useState(null);

  // Группы для фильтров: реестр сотрудников + встречающиеся в событиях.
  // «1л ЭДО» в МПСП — агрегат пяти групп 1-й линии ЭДО; при выборе другой
  // группы МПСП считается только по ней.
  const groupOptions = useMemo(() => {
    const set = new Set();
    for (const g of dataset.employees?.groups || []) if (g?.name) set.add(g.name);
    for (const p of periods) for (const e of p.events || []) if (e?.dept) set.add(e.dept);
    return [...set].sort((a, b) => a.localeCompare(b, 'ru'));
  }, [dataset.employees, periods]);

  const employeeGroupByName = useMemo(() => {
    const map = new Map();
    for (const g of dataset.employees?.groups || []) {
      for (const emp of g.employees || []) {
        if (emp?.name && !map.has(emp.name)) map.set(emp.name, g.name);
      }
    }
    return map;
  }, [dataset.employees]);

  // Верхний фильтр «Группа» сужает события отсутствий (и синхронно группу МПСП).
  const scopedPeriods = useMemo(() => periods.map((p) => {
    if (!groupKey) return p;
    const events = (p.events || []).filter((e) => (
      e.dept === groupKey || employeeGroupByName.get(e.name) === groupKey
    ));
    const byCategory = Object.fromEntries(
      CATEGORY_KEYS.map((k) => [k, events.filter((e) => e.category === k).length]),
    );
    const deptStats = (p.deptStats || []).filter((d) => d.name === groupKey);
    return { ...p, events, totalEvents: events.length, byCategory, deptStats };
  }), [periods, groupKey, employeeGroupByName]);

  const periodIndex = Math.max(
    0,
    scopedPeriods.findIndex((p) => p.key === periodKey),
  );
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

  // Верхний фильтр «Линия» выбирает линию для блока чатов.
  const lineOptions = useMemo(() => {
    if (dataset.chats.lines?.length) return dataset.chats.lines;
    const key = dataset.chats.line?.folder || dataset.chats.line?.key || 'channel,334073';
    return [{
      key,
      folder: key,
      name: dataset.chats.line?.name || '1-я линия ЭДО',
      channels: dataset.chats.line?.channels || [],
    }];
  }, [dataset.chats]);
  const defaultLineKey = lineOptions[0]?.folder || lineOptions[0]?.key || 'channel,334073';
  const activeLineKey = lineOptions.some((l) => (l.folder || l.key) === lineKey) ? lineKey : defaultLineKey;
  const activeLineMeta = lineOptions.find((l) => (l.folder || l.key) === activeLineKey) || lineOptions[0];
  const activeLineLabel = activeLineMeta?.name || '1-я линия ЭДО';
  const activeLineData = activeLineKey === defaultLineKey
    ? dataset.chats
    : (dataset.chats.byLine?.[activeLineKey] || { snapshots: [] });
  const chatSnapshots = activeLineData.snapshots || [];
  const latestSnap = chatSnapshots.at(-1) || null;
  const chatTotals = latestSnap?.totals || null;

  // МПСП: снимки закрытых дней; период может включать несколько дней —
  // итог и показатели усредняются только по дням, где есть данные.
  const mpspDaysMap = dataset.mpsp?.days || {};
  const mpspAllDays = useMemo(() => Object.keys(mpspDaysMap).sort(), [mpspDaysMap]);
  const mpspLatestDay = dataset.mpsp?.latestDay || mpspAllDays.at(-1) || null;
  const mpspGroups = useMemo(() => {
    const available = new Set();
    for (const day of Object.keys(dataset.mpsp?.days || {})) {
      for (const name of Object.keys(dataset.mpsp.days[day]?.groups || {})) available.add(name);
    }
    return [...available].sort((a, b) => a.localeCompare(b, 'ru'));
  }, [dataset.mpsp]);
  const activeMpspGroup = groupKey && mpspGroups.includes(groupKey) ? groupKey : '';
  const mpspScopeLabel = activeMpspGroup || '1л ЭДО';
  const mpspStartDay = mpspPeriod?.start || mpspLatestDay || null;
  const mpspEndDay = mpspPeriod?.end || mpspStartDay || null;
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
  const mpspNegativeRows = mpspDetail.negativeRows;
  const mpspDetailBase = mpspDetailAll ? mpspDetailRows : mpspNegativeRows;
  const mpspDetailFilterDefs = mpspDetail.indicatorDefs.map((def) => ({
    ...def,
    label: MPSP_FILTER_TITLES[def.key] || def.title,
    count: mpspDetailBase.filter((row) => (
      row.indicators.some((ind) => ind.key === def.key && ind.problem)
    )).length,
  }));
  const mpspDetailVisible = mpspDetailIndicator
    ? mpspDetailBase.filter((row) => (
      row.indicators.some((ind) => ind.key === mpspDetailIndicator && ind.problem)
    ))
    : mpspDetailBase;
  const mpspDetailFilterDef = mpspDetailIndicator
    ? (mpspDetail.indicatorDefs.find((def) => def.key === mpspDetailIndicator) || null)
    : null;
  const mpspFgThreshold = mpspDetail.thresholds.fg;
  const mpspCsatThreshold = mpspDetail.thresholds.csat;
  const mpspLatestScope = mpspDayScopes.at(-1) || null;
  const mpspKpiMeta = mpspLatestScope?.scope?.kpi || mpspLatestScope?.snap?.kpi || null;
  const mpspKpiUrl = buildKpiMonthUrl(
    mpspKpiMeta?.sourceUrl || dataset.mpsp?.sourceUrl,
    periodKey || period?.key,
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
  const totalDelta = deltaVs(prevPeriod?.totalEvents, summary.total);
  const pieData = CATEGORY_KEYS.map((key) => ({
    key,
    name: CATEGORY_META[key].label,
    value: summary.byCategory[key],
    fill: CATEGORY_META[key].color,
  })).filter((d) => d.value > 0);

  const topEmployees = summary.employees.slice(0, 6);
  const maxEmployee = topEmployees[0]?.total || 1;

  const deptData = [...summary.departments].sort((a, b) => b.events - a.events);

  const chatTiles = [
    { key: 'completed', value: chatTotals?.completed, icon: CheckCircle2 },
    { key: 'inProgress', value: chatTotals?.inProgress, icon: Clock },
    { key: 'new', value: chatTotals?.new, icon: MessageSquare },
    { key: 'unanswered', value: chatTotals?.unanswered, icon: AlertTriangle },
  ];

  return (
    <div className="page">
      <PageHeader
        eyebrow="Сводка"
        title="Сводка аналитики"
        subtitle={`Период: ${period.label}${groupKey ? ` · ${groupKey}` : ''} · ${activeLineLabel} · данные по событиям и последний срез чатов`}
        actions={
          <div className="overview-filters">
            <label className="select-wrap">
              <span className="select-label">Период</span>
              <select
                className="select"
                value={period.key}
                onChange={(e) => setPeriodKey(e.target.value)}
              >
                {periods.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="select-wrap">
              <span className="select-label">Группа</span>
              <select
                className="select overview-group-select"
                value={groupKey}
                onChange={(e) => {
                  setGroupKey(e.target.value);
                  setMpspDetailAll(false);
                  setMpspDetailIndicator(null);
                  setMpspDrill(null);
                }}
                aria-label="Группа"
              >
                <option value="">Все группы</option>
                {groupOptions.map((group) => (
                  <option key={group} value={group}>{group}</option>
                ))}
              </select>
            </label>
            <label className="select-wrap">
              <span className="select-label">Линия</span>
              <select
                className="select overview-line-select"
                value={activeLineKey}
                onChange={(e) => setLineKey(e.target.value)}
                aria-label="Линия"
              >
                {lineOptions.map((line) => {
                  const key = line.folder || line.key;
                  return <option key={key} value={key}>{line.name}</option>;
                })}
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
                <span className="select-label">Группа</span>
                <select
                  className="select"
                  value={activeMpspGroup}
                  onChange={(e) => {
                    setGroupKey(e.target.value);
                    setMpspDetailAll(false);
                    setMpspDetailIndicator(null);
                    setMpspDrill(null);
                  }}
                  aria-label="Группа для расчёта МПСП"
                >
                  <option value="">1л ЭДО</option>
                  {mpspGroups.map((group) => (
                    <option key={group} value={group}>{group}</option>
                  ))}
                </select>
              </label>
              <MpspPeriodPicker
                days={mpspDaysMap}
                latestDay={mpspLatestDay}
                value={mpspRangeStart ? { start: mpspRangeStart, end: mpspRangeEnd } : null}
                onChange={(next) => {
                  setMpspPeriod(next);
                  setMpspDetailAll(false);
                  setMpspDetailIndicator(null);
                  setMpspDrill(null);
                }}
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
                    >
                      {mpspChartData.map((entry) => (
                        <Cell key={entry.key} fill={entry.fill} />
                      ))}
                    </Pie>
                    <Tooltip
                      content={(
                        <ChartTooltip
                          title="Вклад показателей МПСП"
                          valueFormatter={(value) => fmtScore(value)}
                        />
                      )}
                    />
                  </PieChart>
                </ResponsiveContainer>
                <div className="mpsp-center" aria-label={`Итог МПСП ${fmtScore(mpspAverage.total)} процентов`}>
                  <div className="mpsp-total">{fmtScore(mpspAverage.total)}%</div>
                  <div className="mpsp-total-cap">итог МПСП</div>
                  <div className="mpsp-total-sub">{fmtScore(mpspEarnedExact)} из 100</div>
                </div>
              </div>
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
                    Для возобновлённых чатов и эскалаций на 2л при превышении 5% вклад
                    снижается пропорционально (5% / факт). В расчёт входят сотрудники с
                    данными о времени решения, итерации и реакции (работающие с чатами);
                    FG и CSAT берутся из KPI-схемы (пять групп 1л ЭДО). FG — с частичным
                    зачётом: 90 и выше — 100%, 80–90 — 50%, ниже 80 — 0%. CSAT — средняя
                    оценка клиентов; каждый подтверждённый негатив снижает оценку на 1 балл
                    из 5, цель — не менее 4,5 (включая 4,5). Снимок закрытого дня не пересчитывается при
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
                    <b>{mpspDetailBase.length}</b>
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
                    {mpspDetailRows.length > 0 ? (
                      <div
                        className="mpsp-detail-tabs"
                        role="tablist"
                        aria-label="Фильтр сотрудников в детализации МПСП"
                      >
                        <button
                          type="button"
                          role="tab"
                          aria-selected={!mpspDetailAll}
                          className={`mpsp-detail-tab ${!mpspDetailAll ? 'is-active' : ''}`}
                          onClick={() => setMpspDetailAll(false)}
                        >
                          Снизившие итог <b>{mpspNegativeRows.length}</b>
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={mpspDetailAll}
                          className={`mpsp-detail-tab ${mpspDetailAll ? 'is-active' : ''}`}
                          onClick={() => setMpspDetailAll(true)}
                        >
                          Все сотрудники <b>{mpspDetailRows.length}</b>
                        </button>
                      </div>
                    ) : null}
                    {mpspDetailFilterDef ? (
                      <button
                        type="button"
                        className="mpsp-detail-reset"
                        onClick={() => setMpspDetailIndicator(null)}
                      >
                        Сбросить фильтр: {mpspDetailFilterDef.title}
                      </button>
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
                        ? `В выборке нет сотрудников с показателем ниже цели по «${mpspDetailFilterDef?.title || mpspDetailIndicator}».`
                        : 'Сотрудников, чьи FG или CSAT снизили итог, нет — все заполненные оценки достигают целей.'}
                    </div>
                  ) : (
                    <div className="mpsp-detail-list">
                      {mpspDetailVisible.map((row) => {
                        const failed = row.loss > 0.0005;
                        const rowIndicators = row.indicators.filter((ind) => ind.tone !== 'empty');
                        const neutral = rowIndicators.length === 0;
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
                                  const chipTitle = `${ind.title}: ${ind.valueText} · ${ind.detailLabel}`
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
                                        aria-label={`${row.name}: ${ind.title} ${ind.valueText}. Открыть список ${drillListPhrase}`}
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

      <div className="stats-grid stats-grid-5">
        <StatCard
          label="Всего событий"
          value={fmtNum(summary.total)}
          icon={CalendarOff}
          color="#7c8cff"
          delta={
            totalDelta !== null
              ? { value: totalDelta, label: `к ${prevPeriod.label}`, goodWhenUp: false }
              : null
          }
          onClick={() => onNavigate('violations', { period: period.key })}
          title="Открыть сводку по всем категориям за период"
        />
        {CATEGORY_KEYS.map((key) => {
          const meta = CATEGORY_META[key];
          const value = summary.byCategory[key];
          const prevValue = prevPeriod?.byCategory?.[key];
          const d = deltaVs(prevValue, value);
          return (
            <StatCard
              key={key}
              label={meta.label}
              value={fmtNum(value)}
              icon={CATEGORY_ICONS[key]}
              color={meta.color}
              delta={
                d !== null
                  ? { value: d, label: `к ${prevPeriod.label}`, goodWhenUp: false }
                  : null
              }
              footer={
                <div className="stat-share">
                  <ProgressBar value={pct(value, summary.total)} color={meta.color} />
                  <span>{pct(value, summary.total)}% от всех событий</span>
                </div>
              }
              onClick={() => onNavigate('violations', { category: key, period: period.key })}
              title={`Открыть сводку: ${meta.label} · ${period.label}`}
            />
          );
        })}
      </div>

      <div className="grid grid-2-1">
        <Card>
          <CardHeader
            title="События по подразделениям"
            subtitle={`${summary.deptCount} подразделений · ${period.label}`}
          />
          <div className="chart-box" style={{ height: 330 }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={deptData}
                layout="vertical"
                margin={{ top: 4, right: 16, bottom: 0, left: 4 }}
                barCategoryGap="28%"
              >
                <CartesianGrid horizontal={false} stroke="rgba(148,163,184,0.12)" />
                <XAxis
                  type="number"
                  allowDecimals={false}
                  tick={{ fill: '#8b98b8', fontSize: 12 }}
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  type="category"
                  dataKey="label"
                  width={128}
                  tick={{ fill: '#c7d0e6', fontSize: 12 }}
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
          <ChartLegend
            items={CATEGORY_KEYS.map((key) => ({
              label: CATEGORY_META[key].label,
              color: CATEGORY_META[key].color,
            }))}
          />
        </Card>

        <Card>
          <CardHeader title="Структура событий" subtitle="Доли категорий за период" />
          <div className="donut-wrap">
            <div className="donut-chart" style={{ height: 220 }}>
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie isAnimationActive={false}
                    data={pieData}
                    dataKey="value"
                    nameKey="name"
                    innerRadius={64}
                    outerRadius={92}
                    paddingAngle={3}
                    cornerRadius={6}
                    stroke="none"
                  >
                    {pieData.map((entry) => (
                      <Cell key={entry.key} fill={entry.fill} />
                    ))}
                  </Pie>
                  <Tooltip content={<ChartTooltip />} />
                </PieChart>
              </ResponsiveContainer>
              <div className="donut-center">
                <div className="donut-total">{fmtNum(summary.total)}</div>
                <div className="donut-caption">событий</div>
              </div>
            </div>
            <div className="legend-list">
              {CATEGORY_KEYS.map((key) => {
                const meta = CATEGORY_META[key];
                const value = summary.byCategory[key];
                return (
                  <div className="legend-row" key={key}>
                    <span className="legend-dot" style={{ background: meta.color }} />
                    <span className="legend-name">{meta.label}</span>
                    <span className="legend-value">{fmtNum(value)}</span>
                    <span className="legend-pct">{pct(value, summary.total)}%</span>
                  </div>
                );
              })}
            </div>
          </div>
        </Card>
      </div>

      <div className="grid grid-2">
        <Card>
          <CardHeader
            title="Динамика по месяцам"
            subtitle="Общее число событий в сохранённых отчётах"
          />
          <div className="chart-box" style={{ height: 250 }}>
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={trend} margin={{ top: 10, right: 12, bottom: 0, left: -12 }}>
                <defs>
                  <linearGradient id="trendFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#7c8cff" stopOpacity={0.45} />
                    <stop offset="100%" stopColor="#7c8cff" stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid vertical={false} stroke="rgba(148,163,184,0.12)" />
                <XAxis
                  dataKey="label"
                  tick={{ fill: '#8b98b8', fontSize: 12 }}
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  allowDecimals={false}
                  tick={{ fill: '#8b98b8', fontSize: 12 }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip content={<ChartTooltip />} />
                <Area isAnimationActive={false}
                  type="monotone"
                  dataKey="total"
                  name="Событий"
                  stroke="#7c8cff"
                  strokeWidth={2.5}
                  fill="url(#trendFill)"
                  activeDot={{ r: 5, strokeWidth: 0, fill: '#a5b0ff' }}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </Card>

        <Card>
          <CardHeader
            title="Топ сотрудников"
            subtitle="По числу событий за выбранный период"
            actions={
              <button
                type="button"
                className="link-btn"
                onClick={() => onNavigate('violations', { period: period.key })}
              >
                Все отсутствия <ArrowRight size={14} />
              </button>
            }
          />
          <div className="top-list">
            {topEmployees.length === 0 ? (
              <EmptyState title="Событий нет" />
            ) : (
              topEmployees.map((emp, i) => (
                <div className="top-row" key={emp.name}>
                  <span className="rank">{i + 1}</span>
                  <span className="avatar">{initials(emp.name)}</span>
                  <div className="top-info">
                    <div className="top-name-row">
                      <span className="top-name">{emp.name}</span>
                      <span className="top-count">{emp.total}</span>
                    </div>
                    <ProgressBar value={(emp.total / maxEmployee) * 100} color="#7c8cff" height={5} />
                  </div>
                </div>
              ))
            )}
          </div>
        </Card>
      </div>

      <Card className="chat-banner">
        <div className="chat-banner-head">
          <div>
            <div className="chat-banner-title">
              <span className="chat-banner-icon">
                <MessageSquare size={16} />
              </span>
              Чаты
            </div>
            <div className="chat-banner-sub">
              {activeLineLabel} · Последний срез: {latestSnap ? fmtDateTime(latestSnap.ts.replace(' ', 'T')) : 'нет данных'}
              {latestSnap ? ` · ${latestSnap.rows.length} операторов в срезе` : ''}
            </div>
          </div>
          <button type="button" className="btn-primary" onClick={() => onNavigate('chats')}>
            Открыть раздел <ArrowRight size={14} />
          </button>
        </div>
        <div className="chat-banner-tiles">
          {chatTiles.map(({ key, value, icon: Icon }) => (
            <div className="chat-tile" key={key}>
              <span
                className="chat-tile-icon"
                style={{
                  color: CHAT_METRICS[key].color,
                  background: `${CHAT_METRICS[key].color}1f`,
                }}
              >
                <Icon size={16} />
              </span>
              <div>
                <div className="chat-tile-value">{value != null ? fmtNum(value) : '—'}</div>
                <div className="chat-tile-label">{CHAT_METRICS[key].label}</div>
              </div>
            </div>
          ))}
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
        onNavigate={onNavigate}
        onClose={() => setMpspDrill(null)}
      />
    </div>
  );
}
