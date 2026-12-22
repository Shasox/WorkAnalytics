import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowLeft,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Link2,
  MessageCircle,
  MessageSquare,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  TrendingUp,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { CHAT_METRICS, CHAT_METRIC_KEYS } from '../lib/constants';
import { summarizeOperatorDay } from '../lib/analytics';
import {
  PERIOD_OPTIONS, anchorFromDay, anchorToDay, buildCoverageIntervals, buildEventTimelineSnapshots,
  buildRangeSeries, chartStepMinutesForDays, monthLabelRu, rangeDaysCount, rangeForAnchor,
} from '../lib/chatFilters';
import {
  OVERVIEW_DIRECTIONS,
  getOverviewLine,
  getOverviewLineByChatKey,
  linesForDirection,
  normalizeDirectionId,
  normalizeLineId,
} from '../lib/overviewScope';
import { usePersistentState } from '../lib/persistentState';
import { fmtDate, fmtDateShort, fmtDateTime, fmtDayLabel, fmtDuration, fmtNum, fmtRange, initials } from '../lib/format';
import { isSameChatTarget, useLastOpenedChat } from '../lib/chatOpenTracker';
import ChatOpenLink from '../components/ChatOpenLink';
import PeriodRangePicker from '../components/PeriodRangePicker';
import {
  Badge,
  Card,
  CardHeader,
  ChartTooltip,
  EmptyState,
  PageHeader,
  ProgressBar,
  StatCard,
} from '../components/ui';

const DEFAULT_METRICS = ['new', 'inProgress', 'unanswered', 'answered'];
const CLOSED_DAY_KPI_KEYS = ['completed', 'resumed'];
const TOP_LIMIT = 10;
// Постраничный вывод тяжёлых таблиц: за длинный период в них тысячи строк,
// поэтому в DOM рендерим первые N и догружаем по кнопке «Показать ещё».
const DETAIL_VISIBLE_INITIAL = 100;
const DETAIL_VISIBLE_STEP = 200;
const TIME_VISIBLE_INITIAL = 100;
const TIME_VISIBLE_STEP = 200;

function mskTodayDay() {
  return new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
const CHART_ZOOM_LEVELS = [1, 1.5, 2, 3, 4, 6, 8];

function stepChartZoom(current, direction) {
  const cur = Number(current) || 1;
  if (direction > 0) {
    const next = CHART_ZOOM_LEVELS.find((z) => z > cur + 0.001);
    return next ?? CHART_ZOOM_LEVELS[CHART_ZOOM_LEVELS.length - 1];
  }
  const prev = [...CHART_ZOOM_LEVELS].reverse().find((z) => z < cur - 0.001);
  return prev ?? 1;
}
const TIMING_TARGETS = {
  reaction: 60, // цель: 1 минута
  iteration: 5 * 60, // цель: 5 минут
  solution: 20 * 60, // цель: 20 минут
};
const TIMING_TARGET_LABELS = {
  reaction: '1 мин',
  iteration: '5 мин',
  solution: '20 мин',
};

// Статусы-события из handoffs (бейджи в «Статусе» обеих детализаций).
// В «Детализации чатов» фильтр идёт по событиям чата, в «Детализации по
// времени» — по фактически показанному бейджу сегмента.
const HANDOFF_STATUS_OPTIONS = [
  { value: 'handoff_transfer', label: 'Передача' },
  { value: 'handoff_transfer_in', label: 'Принял передачу' },
  { value: 'handoff_return', label: 'Возврат в очередь' },
  { value: 'handoff_retake', label: 'Перехват из очереди' },
  { value: 'handoff_retake_same', label: 'Забрал обратно' },
];
const HANDOFF_STATUS_LABELS = Object.fromEntries(
  HANDOFF_STATUS_OPTIONS.map((option) => [option.value, option.label]),
);

const TIME_STATUS_OPTIONS = [
  { value: '', label: 'Все статусы' },
  { value: 'closed', label: 'Завершено' },
  { value: 'transferred', label: 'Передан' },
  { value: 'resumed', label: 'Возобновлён' },
  { value: 'answered', label: 'Отвеченные' },
  { value: 'unanswered', label: 'Неотвеченные' },
  { value: 'new', label: 'Новые' },
  ...HANDOFF_STATUS_OPTIONS,
];

const TIME_YES_NO_REACTION = [
  { value: '', label: 'Реакция до 1 минуты' },
  { value: 'yes', label: 'Да' },
  { value: 'no', label: 'Нет' },
];
const TIME_YES_NO_ITERATION = [
  { value: '', label: 'Итерация до 5 минут' },
  { value: 'yes', label: 'Да' },
  { value: 'no', label: 'Нет' },
];
const TIME_YES_NO_SOLUTION = [
  { value: '', label: 'Решение до 20 минут' },
  { value: 'yes', label: 'Да' },
  { value: 'no', label: 'Нет' },
];

const DETAIL_STATUSES = [
  { key: 'closed', label: 'Завершено', tone: 'violet' },
  { key: 'resumed', label: 'Возобновлено', tone: 'orange' },
  { key: 'in_progress', label: 'В работе', tone: 'amber' },
  { key: 'unanswered', label: 'Неотвеченные', tone: 'red' },
  { key: 'answered', label: 'Отвеченные', tone: 'green' },
  { key: 'new', label: 'Новые (очередь)', tone: 'blue' },
  ...HANDOFF_STATUS_OPTIONS.map((option) => ({
    key: option.value,
    label: option.label,
    tone: option.value === 'handoff_return'
      ? 'amber'
      : option.value === 'handoff_transfer' || option.value === 'handoff_transfer_in'
        ? 'violet'
        : 'blue',
  })),
  { key: 'all', label: 'Все статусы', tone: 'neutral' },
];

const BASE_STATUS_META = {
  new: { label: 'Новые', tone: 'blue' },
  unanswered: { label: 'Неотвеченные', tone: 'red' },
  answered: { label: 'Отвеченные', tone: 'green' },
  transferred: { label: 'Передан', tone: 'orange' },
  closed: { label: 'Завершено', tone: 'violet' },
};

function shortPersonName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[1][0]}.`;
}

function fmtWait(sec) {
  if (sec == null || Number.isNaN(Number(sec))) return '—';
  const s = Math.max(0, Math.round(Number(sec)));
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} мин`;
  return `${Math.floor(m / 60)} ч ${m % 60} мин`;
}

function compareTimingSessions(a, b) {
  const sa = Number(a.session) || 1;
  const sb = Number(b.session) || 1;
  if (sa !== sb) return sa - sb;
  const oa = Number(a.operatorSegment) || Number(a.segment) || 1;
  const ob = Number(b.operatorSegment) || Number(b.segment) || 1;
  if (oa !== ob) return oa - ob;
  return String(a.takenAt || a.sessionStartAt || '').localeCompare(String(b.takenAt || b.sessionStartAt || ''));
}

function fmtStamp(ts) {
  const s = String(ts || '');
  return s.length >= 16 ? s.slice(11, 16) : s;
}

function parseTimingMs(value) {
  if (!value) return null;
  let s = String(value).trim().replace(' ', 'T');
  s = s.replace(/([+-]\d{2})$/, '$1:00');
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) s += '+03:00';
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

/* ---------- События «Передач и возобновлений» в «Статусе» детализаций ---------- */

function handoffTimeMs(h) {
  return parseTimingMs(h?.at) ?? parseTimingMs(h?.atIso) ?? null;
}

function handoffNear(atMs, boundaryMs, toleranceMs = 180000) {
  if (atMs == null || boundaryMs == null) return false;
  return Math.abs(Number(atMs) - Number(boundaryMs)) <= toleranceMs;
}

function timingStartMs(t) {
  if (!t) return null;
  return parseTimingMs(
    t.takenAt || t.sessionStartAt || t.sessionStartRaw || t.lineArrivalAt || t.createdAt,
  );
}

function timingEndMs(t) {
  if (!t) return null;
  return parseTimingMs(
    t.segmentEndAt || t.segmentEndRaw || t.closedAt || t.sessionEndAt || t.sessionEndRaw,
  );
}

function handoffMatchesOperator(timing, uuid, name) {
  const tUid = String(timing?.operatorUuid || '').trim().toLowerCase();
  const hUid = String(uuid || '').trim().toLowerCase();
  if (tUid && hUid) return tUid === hUid;
  const tName = String(timing?.operatorName || '').trim().toLowerCase();
  const hName = String(name || '').trim().toLowerCase();
  return Boolean(tName && hName && tName === hName);
}

function handoffEventTitle(h) {
  const time = fmtStamp(h?.at || h?.atIso || '');
  const atPart = time ? ` в ${time}` : '';
  if (h?.kind === 'return') {
    return `${h.fromName || 'Оператор'} вернул чат в очередь${atPart}`;
  }
  if (h?.kind === 'retake') {
    const wait = h.waitSecs != null ? ` · ожидание ${fmtWait(h.waitSecs)}` : '';
    return `${h.toName || 'Оператор'} ${h.sameOperator ? 'забрал чат обратно' : 'взял чат из очереди'}${atPart}${wait}`;
  }
  if (h?.kind === 'transfer') {
    return `${h.fromName || 'Оператор'} → ${h.toName || 'Очередь'}${atPart}`;
  }
  return '';
}

function handoffBadgeOf(h) {
  if (h?.kind === 'return') {
    return { key: `return-${h.id || h.at}`, label: 'Возврат в очередь', tone: 'amber', title: handoffEventTitle(h) };
  }
  if (h?.kind === 'retake') {
    return {
      key: `retake-${h.id || h.at}`,
      label: h.sameOperator ? 'Забрал обратно' : 'Перехват из очереди',
      tone: 'blue',
      title: handoffEventTitle(h),
    };
  }
  if (h?.kind === 'transfer') {
    return { key: `transfer-${h.id || h.at}`, label: 'Передача', tone: 'violet', title: handoffEventTitle(h) };
  }
  return null;
}

function handoffBadgesForTiming(timing, handoffs) {
  if (!timing || !Array.isArray(handoffs) || !handoffs.length) return [];
  const startMs = timingStartMs(timing);
  const endMs = timingEndMs(timing);
  const badges = [];
  for (const h of handoffs) {
    if (!h || !h.kind || h.kind === 'resume') continue;
    const atMs = handoffTimeMs(h);
    if (h.kind === 'return') {
      if (!handoffMatchesOperator(timing, h.from, h.fromName)) continue;
      if (!handoffNear(atMs, endMs ?? startMs)) continue;
      const badge = handoffBadgeOf(h);
      if (badge) badges.push(badge);
    } else if (h.kind === 'retake') {
      if (!handoffMatchesOperator(timing, h.to, h.toName)) continue;
      if (!handoffNear(atMs, startMs)) continue;
      const badge = handoffBadgeOf(h);
      if (badge) badges.push(badge);
    } else if (h.kind === 'transfer') {
      if (handoffMatchesOperator(timing, h.from, h.fromName) && handoffNear(atMs, endMs ?? startMs)) {
        const badge = handoffBadgeOf(h);
        if (badge) badges.push({ ...badge, key: `transfer-out-${h.id || h.at}` });
      } else if (handoffMatchesOperator(timing, h.to, h.toName) && handoffNear(atMs, startMs)) {
        const badge = handoffBadgeOf(h);
        if (badge) {
          badges.push({
            ...badge,
            key: `transfer-in-${h.id || h.at}`,
            label: 'Принял передачу',
            title: `${h.toName || 'Оператор'} принял чат от ${h.fromName || 'оператора'}${h.at ? ` в ${fmtStamp(h.at)}` : ''}`,
          });
        }
      }
    }
  }
  return badges;
}

function handoffBadgesForChat(handoffs) {
  if (!Array.isArray(handoffs) || !handoffs.length) return [];
  return handoffs
    .filter((h) => h && h.kind && h.kind !== 'resume')
    .slice()
    .sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')))
    .map((h) => handoffBadgeOf(h))
    .filter(Boolean);
}

function fmtChatCreatedClock(value) {
  if (!value) return '';
  const raw = String(value).trim();
  const ms = parseTimingMs(raw);
  if (ms != null) {
    const d = new Date(ms + 3 * 60 * 60 * 1000);
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  }
  const m = /^\d{4}-\d{2}-\d{2}[ T](\d{2}):(\d{2})/.exec(raw);
  return m ? `${m[1]}:${m[2]}` : '';
}

function parseUuidFromQuery(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  const m = /consultations\/([0-9a-f-]{36})/i.exec(s);
  if (m) return m[1].toLowerCase();
  const m2 = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(s);
  return m2 ? m2[1].toLowerCase() : '';
}

function fmtAvgDecimal(value) {
  if (value == null || !Number.isFinite(Number(value))) return '';
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(Number(value));
}

function fmtFileSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} КБ`;
  return `${(n / (1024 * 1024)).toFixed(1)} МБ`;
}

function parseSnapshotMoment(snap) {
  const raw = String(snap?.ts || '').trim();
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(raw);
  if (m) {
    const hh = Number(m[2]);
    const mm = Number(m[3]);
    const ss = Number(m[4] || 0);
    return {
      day: m[1],
      seconds: hh * 3600 + mm * 60 + ss,
      timeLabel: `${m[2]}:${m[3]}`,
      fullLabel: `${m[2]}:${m[3]}:${String(ss).padStart(2, '0')}`,
    };
  }
  const ms = parseTimingMs(snap?.iso);
  if (ms == null) return null;
  const d = new Date(ms + 3 * 60 * 60 * 1000);
  const day = d.toISOString().slice(0, 10);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = d.getUTCSeconds();
  return {
    day,
    seconds: d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + ss,
    timeLabel: `${hh}:${mm}`,
    fullLabel: `${hh}:${mm}:${String(ss).padStart(2, '0')}`,
  };
}

function parseClockMinutes(value) {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(value || '').trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}

function chartRowMinutesOfDay(row) {
  for (const candidate of [row?.ts, row?.fullLabel, row?.key]) {
    const m = /(?:^|[ T])(\d{1,2}):(\d{2})(?::\d{2})?/.exec(String(candidate || ''));
    if (!m) continue;
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (hh <= 23 && mm <= 59) return hh * 60 + mm;
  }
  const m = /(\d{1,2}):(\d{2})/.exec(String(row?.label || ''));
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  return hh <= 23 && mm <= 59 ? hh * 60 + mm : null;
}

function addIsoDays(day, delta) {
  const d = new Date(`${String(day || '').slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  d.setUTCDate(d.getUTCDate() + Number(delta || 0));
  return d.toISOString().slice(0, 10);
}

function dayMonthLabel(day) {
  const s = String(day || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s.slice(8, 10)}.${s.slice(5, 7)}` : s;
}

function formatDayDiff(currentValue, prevValue) {
  const cur = Number(currentValue) || 0;
  const prev = Number(prevValue) || 0;
  const diff = cur - prev;
  if (!(prev > 0)) {
    if (Math.abs(diff) < 1e-9) return { text: '0%', trend: 'flat', icon: Minus };
    return {
      text: `${diff > 0 ? '+' : ''}${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(diff)}`,
      trend: diff > 0 ? 'up' : 'down',
      icon: diff > 0 ? ArrowUpRight : ArrowDownRight,
      noPercent: true,
    };
  }
  const rawPct = (diff / prev) * 100;
  const pct = Math.abs(rawPct) < 0.05 ? 0 : rawPct;
  const pctText = `${pct > 0 ? '+' : ''}${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(pct)}%`;
  return {
    text: pctText,
    trend: diff > 0 ? 'up' : diff < 0 ? 'down' : 'flat',
    icon: diff > 0 ? ArrowUpRight : diff < 0 ? ArrowDownRight : Minus,
  };
}

function DayDiffFooter({ value, prevKey, comparison }) {
  if (!comparison) return null;
  const isClosedPeriod = comparison.mode === 'closed-period';
  if (!comparison.available) {
    return (
      <span
        className="day-diff is-empty"
        title={isClosedPeriod
          ? 'Нет данных за предыдущий период'
          : 'Нет данных за прошлый день (ни срезов, ни событий чатов)'}
      >
        нет данных за {comparison.prevDateLabel}
      </span>
    );
  }
  const prevValue = Number(comparison.totals?.[prevKey] ?? 0);
  const formatted = formatDayDiff(value, prevValue);
  const DiffIcon = formatted.icon;
  const prevTime = comparison.snapshotTimeLabel || comparison.timeLabel || '';
  const periodLabel = isClosedPeriod
    ? (Number(comparison.days) > 1 ? 'Прошлый период' : 'Прошлый день')
    : 'Прошлый день';
  const sourceNote = !isClosedPeriod && comparison.snapshotTs
    ? comparison.basis === 'events'
      ? ` (оценка по событиям чатов: ${comparison.snapshotTs})`
      : comparison.basis === 'nearest'
        ? ` (ближайший доступный срез: ${comparison.snapshotTs})`
        : ` (срез ${comparison.snapshotTs})`
    : '';
  const title = `${periodLabel}, ${comparison.prevDateLabel}${!isClosedPeriod && prevTime ? ` в ${prevTime}` : ''}${sourceNote}: ${fmtNum(prevValue)} · сейчас ${fmtNum(value)}`;
  return (
    <span className={`day-diff is-${formatted.trend}`} title={title}>
      <DiffIcon size={12} />
      <span className="day-diff-pct">{formatted.text}</span>
    </span>
  );
}

function AutoReplyBadge({ timing }) {
  const count = Number(timing?.autoReplyCount) || 0;
  if (!count) return null;
  const times = [];
  if (timing.autoReplyAt) times.push(fmtDateTime(timing.autoReplyAt));
  if (count > 1 && timing.autoReplyLastAt) times.push(fmtDateTime(timing.autoReplyLastAt));
  const whenText = times.length ? `: ${times.join(' — ')}` : '';
  const countText = count > 1 ? ` ×${count}` : '';
  const operatorHint = timing.operatorName ? ` (${timing.operatorName})` : '';
  return (
    <span
      className="auto-reply-mark"
      title={`В сессии консультации${operatorHint} клиент ответил после сервисного уведомления «Жду вашу обратную связь»${whenText} — это ожидание клиента. Уведомления «Спасибо за ожидание…» о нагрузке и уведомления после последнего сообщения оператора перед закрытием чата не учитываются. Счётчик ведётся только по этой сессии сотрудника.`}
    >
      <Badge tone="blue" dot>Ждали клиента{countText}</Badge>
    </span>
  );
}

function CompletedCandleShape(props) {
  const {
    x, y, width, height, fill,
  } = props || {};
  if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) return null;
  const w = Math.max(2, Number(width) || 8);
  const h = Math.max(0, Number(height) || 0);
  const bodyWidth = Math.max(3, w * 0.62);
  const bodyX = x + (w - bodyWidth) / 2;
  const cx = x + w / 2;
  return (
    <g>
      <line x1={cx} y1={y - 2} x2={cx} y2={y + h + 2} stroke={fill} strokeWidth={1.2} />
      {h > 0 ? (
        <rect
          x={bodyX}
          y={y}
          width={bodyWidth}
          height={h}
          rx={1.5}
          fill={fill}
          fillOpacity={0.78}
        />
      ) : null}
    </g>
  );
}

function timingSolutionTitle(t) {
  if (!t) return undefined;
  if (t.noReply) {
    return t.status === 'transferred'
      ? 'Оператор взял чат, не ответил клиенту и передал дальше — время на руках, в решение не засчитано (0 с)'
      : 'Оператор взял чат и не ответил клиенту — время на руках, в решение не засчитано (0 с)';
  }
  if (t.status === 'transferred') {
    return `Чат передан дальше — учтено время до передачи${t.solutionAt ? `: ${fmtDateTime(t.solutionAt)}` : ''}`;
  }
  if (t.solutionBasis === 'closed') return `Учтено время закрытия${t.solutionAt ? `: ${fmtDateTime(t.solutionAt)}` : ''}`;
  if (t.solutionBasis === 'last_message') return 'Учтено время последнего сообщения (автозакрытие позже)';
  if (t.solutionBasis === 'return') return `Учтено время до возврата в очередь${t.solutionAt ? `: ${fmtDateTime(t.solutionAt)}` : ''}`;
  return undefined;
}

function SolutionDisplay({ timing }) {
  if (!timing) return <>—</>;
  if (timing.noReply) {
    // Взял чат, не ответил клиенту и передал/вернул дальше: статус уже
    // показан в столбце «Статус», дублирующую приписку «передал» не выводим.
    if (timing.status === 'transferred') {
      return (
        <span className="solution-value">
          <span className="muted">—</span>
        </span>
      );
    }
    const held = timing.heldSec != null ? timing.heldSec : (timing.solutionSec ?? 0);
    return (
      <span className="solution-value">
        <span>{fmtDuration(held)}</span>
        <span className="solution-note is-noreply">не отвечал</span>
      </span>
    );
  }
  return (
    <span className="solution-value">
      <span>{fmtDuration(timing.solutionSec)}</span>
    </span>
  );
}

function emptyStat(op, uuid) {
  return {
    key: uuid || op, uuid: uuid || null, op, dept: '',
    polls: 0, activePolls: 0, avgWork: 0, maxWork: 0, lastWork: 0,
    lastClosed: 0, lastU: 0, lastA: 0, lastOverdue: 0, lastChats: [],
    alert: null, lastSeenTs: null,
    returns: 0, transfersOut: 0, transfersIn: 0, retakes: 0,
  };
}

function EmployeeMultiSelect({ values, options, onChange }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const wrapRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const handleOutside = (event) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target)) {
        setOpen(false);
        setQuery('');
      }
    };
    const handleKey = (event) => {
      if (event.key === 'Escape') {
        setOpen(false);
        setQuery('');
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('click', handleOutside);
    document.addEventListener('touchstart', handleOutside, { passive: true });
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('click', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  const selectedSet = new Set(values);
  const q = query.trim().toLowerCase();
  const filtered = q ? options.filter((o) => o.toLowerCase().includes(q)) : options;
  const summary = values.length === 0
    ? 'Все сотрудники'
    : values.length === 1
      ? values[0]
      : `${values.length} сотр.: ${values.slice(0, 2).join(', ')}${values.length > 2 ? '…' : ''}`;

  const toggle = (name) => {
    if (selectedSet.has(name)) onChange(values.filter((v) => v !== name));
    else onChange([...values, name]);
  };

  return (
    <div className="combobox combobox-multi" ref={wrapRef}>
      <input
        type="text"
        className="select combobox-input"
        value={open ? query : summary}
        placeholder={open ? 'Поиск по имени…' : 'Все сотрудники'}
        title={values.length ? values.join(', ') : 'Все сотрудники'}
        role="combobox"
        aria-label="Сотрудник"
        aria-expanded={open}
        aria-autocomplete="list"
        autoComplete="off"
        onFocus={() => { setOpen(true); setQuery(''); }}
        onClick={() => { setOpen(true); setQuery(''); }}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            if (filtered.length === 1) toggle(filtered[0]);
          }
        }}
      />
      {open ? (
        <div className="combobox-list" role="listbox" aria-multiselectable="true">
          <button
            type="button"
            className={`combobox-option combobox-option-multi ${!values.length ? 'is-selected' : ''}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onChange([])}
          >
            <span className={`combobox-check ${!values.length ? 'is-checked' : ''}`}>✓</span>
            <span>Все сотрудники</span>
          </button>
          {filtered.length ? filtered.map((name) => {
            const checked = selectedSet.has(name);
            return (
              <button
                type="button"
                key={name}
                className={`combobox-option combobox-option-multi ${checked ? 'is-selected' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => toggle(name)}
              >
                <span className={`combobox-check ${checked ? 'is-checked' : ''}`}>✓</span>
                <span>{name}</span>
              </button>
            );
          }) : (
            <div className="combobox-empty">Ничего не найдено</div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function FilterSelect({ value, options, onChange, ariaLabel, searchPlaceholder = 'Поиск…' }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const wrapRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const handleOutside = (event) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target)) {
        setOpen(false);
        setQuery('');
      }
    };
    const handleKey = (event) => {
      if (event.key === 'Escape') {
        setOpen(false);
        setQuery('');
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('click', handleOutside);
    document.addEventListener('touchstart', handleOutside, { passive: true });
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('click', handleOutside);
      document.removeEventListener('touchstart', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  const list = options || [];
  const currentValue = value || '';
  const selected = list.find((opt) => (opt.value || '') === currentValue) || list[0]
    || { value: '', label: '' };
  const selectedLabel = selected.label || '';
  const q = query.trim().toLowerCase();
  const filtered = q
    ? list.filter((opt) => String(opt.label || '').toLowerCase().includes(q))
    : list;
  const choose = (next) => {
    onChange(next);
    setOpen(false);
    setQuery('');
  };

  return (
    <div className="combobox combobox-single" ref={wrapRef}>
      <input
        type="text"
        className="select combobox-input"
        value={open ? query : selectedLabel}
        placeholder={open ? searchPlaceholder : selectedLabel}
        title={selectedLabel}
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-autocomplete="list"
        autoComplete="off"
        onFocus={() => { setOpen(true); setQuery(''); }}
        onClick={() => { setOpen(true); setQuery(''); }}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            if (filtered.length === 1) choose(filtered[0].value || '');
          }
        }}
      />
      {open ? (
        <div className="combobox-list" role="listbox">
          {filtered.length ? filtered.map((opt) => {
            const checked = currentValue === (opt.value || '');
            return (
              <button
                type="button"
                key={opt.value || '__all__'}
                className={`combobox-option combobox-option-multi ${checked ? 'is-selected' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(opt.value || '')}
              >
                <span className={`combobox-check ${checked ? 'is-checked' : ''}`}>✓</span>
                <span>{opt.label}</span>
              </button>
            );
          }) : (
            <div className="combobox-empty">Ничего не найдено</div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function pluralIterations(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'итерация';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'итерации';
  return 'итераций';
}

function fmtIteration(t) {
  const base = fmtDuration(t?.iterationSec);
  const count = Number(t?.iterationsCount);
  if (!count || count <= 0) return base;
  return `${base} (${count} ${pluralIterations(count)})`;
}

// Оператор присутствует в текущем срезе, только если у него идёт рабочая
// смена (есть активные чаты/счётчики). Сотрудники, у которых смена уже
// закончилась и остались только «Завершённые» за день, в виджет не попадают.
function isOperatorActiveInSlice(row) {
  if (!row) return false;
  if (row.onShift === false) return false;
  const w = Number(row.w) || 0;
  const u = Number(row.u) || 0;
  const a = Number(row.a) || 0;
  if (w > 0 || u > 0 || a > 0) return true;
  if (Array.isArray(row.chatDetails) && row.chatDetails.length > 0) return true;
  if (Array.isArray(row.chats) && row.chats.length > 0) return true;
  return false;
}

function snapshotMomentMs(snap) {
  const moment = parseSnapshotMoment(snap);
  if (!moment) return null;
  return parseTimingMs(`${moment.day}T${moment.fullLabel}+03:00`);
}

function timingSessionStartMs(t) {
  for (const key of ['takenAt', 'sessionStartAt', 'sessionStartRaw', 'lineArrivalAt']) {
    const ms = parseTimingMs(t?.[key]);
    if (ms != null) return ms;
  }
  return null;
}

function timingSessionEndMs(t) {
  for (const key of ['closedAt', 'sessionEndAt', 'sessionEndRaw', 'segmentEndAt', 'segmentEndRaw']) {
    const ms = parseTimingMs(t?.[key]);
    if (ms != null) return ms;
  }
  return null;
}

/**
 * Чат считается «в работе» на момент среза, только если его последняя
 * сессия (начавшаяся не позже среза) ещё не закрыта и не передана.
 * Это убирает из виджета «Операторы онлайн» чаты, которые Saby мог
 * показать в списке оператора с задержкой: закрытые сотрудником или
 * переданные на 2-ю линию (как 31536022 и 31534740 у Белякова Андрея).
 */
function isChatActiveAtSnapshot(chat, momentMs, timingsById) {
  if (!chat) return false;
  const id = String(chat.id || '');
  if (!id || momentMs == null) return true;
  const list = timingsById.get(id) || [];
  if (!list.length) return true;
  const sorted = [...list].sort(compareTimingSessions);
  const relevant = sorted.filter((t) => {
    const startMs = timingSessionStartMs(t);
    return startMs == null || startMs <= momentMs;
  });
  if (!relevant.length) return true;
  const last = relevant[relevant.length - 1];
  let endMs = timingSessionEndMs(last);
  if (endMs == null && (last?.status === 'closed' || last?.status === 'transferred')) {
    endMs = parseTimingMs(last?.lastMessageAt);
  }
  if (endMs != null && endMs <= momentMs) return false;
  return true;
}

function calcTimeMetric(list, key, target = null) {
  const values = list
    .map((t) => t[key])
    .filter((v) => v != null && Number.isFinite(Number(v)) && Number(v) >= 0)
    .map(Number);
  if (!values.length) return { count: 0, avg: null, median: null, max: null, met: 0, pct: null };
  const sorted = [...values].sort((a, b) => a - b);
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
  const met = target != null ? values.filter((v) => v <= target).length : null;
  const pct = target != null && values.length ? Math.round((met / values.length) * 100) : null;
  return { count: values.length, avg, median, max: sorted[sorted.length - 1], met, pct };
}

/**
 * Среднее время ответа клиента в чате (сек): от сообщения оператора до
 * ответа клиента. Если есть сумма и число замеров — точное среднее, иначе
 * округлённое значение из тайминга.
 */
function timingClientResponseSec(t) {
  const cnt = Number(t?.clientResponseCount) || 0;
  const total = Number(t?.clientResponseTotalSec);
  if (cnt > 0 && Number.isFinite(total) && total >= 0) return total / cnt;
  if (t?.clientResponseSec != null && Number.isFinite(Number(t.clientResponseSec))) {
    return Number(t.clientResponseSec);
  }
  return null;
}

function timingClientResponseTitle(t) {
  const sec = timingClientResponseSec(t);
  if (sec == null) return 'Нет данных об ответах клиента в этом чате';
  const cnt = Number(t?.clientResponseCount) || 0;
  return `Среднее время ответа клиента после сообщения оператора: ${fmtDuration(sec)}${cnt > 0 ? ` (замеров: ${fmtNum(cnt)})` : ''}`;
}

function finiteTimingSec(value) {
  if (value == null) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/** Значение столбца «Решение» для сортировки — то же, что показано в ячейке. */
function timingSolutionSortSec(t) {
  if (!t) return null;
  if (t.noReply) {
    if (t.status === 'transferred') return null;
    return finiteTimingSec(t.heldSec != null ? t.heldSec : (t.solutionSec ?? 0));
  }
  return finiteTimingSec(t.solutionSec);
}

/** Столбцы «Детализации по времени», по которым можно сортировать кликом по заголовку. */
const TIME_SORT_COLUMNS = {
  clientResponse: timingClientResponseSec,
  reaction: (t) => finiteTimingSec(t?.reactionSec),
  iteration: (t) => finiteTimingSec(t?.iterationSec),
  solution: timingSolutionSortSec,
};

const TIME_METRIC_KEYS = ['reaction', 'iteration', 'iterationCount', 'solution'];

/** Полный набор метрик для карточек времени по выборке таймингов. */
function calcTimeMetrics(list) {
  let clientTotalSec = 0;
  let clientTotalCount = 0;
  let clientSessionCount = 0;
  const clientSessionAvgs = [];
  for (const t of list || []) {
    const cnt = Number(t.clientResponseCount) || 0;
    const total = Number(t.clientResponseTotalSec);
    if (cnt > 0 && Number.isFinite(total) && total >= 0) {
      clientTotalSec += total;
      clientTotalCount += cnt;
      clientSessionCount += 1;
    } else if (t.clientResponseSec != null && Number.isFinite(Number(t.clientResponseSec))) {
      clientSessionAvgs.push(Number(t.clientResponseSec));
      clientSessionCount += 1;
    }
  }
  let clientResponseAvg = null;
  if (clientTotalCount > 0) clientResponseAvg = clientTotalSec / clientTotalCount;
  else if (clientSessionAvgs.length) {
    clientResponseAvg = clientSessionAvgs.reduce((a, b) => a + b, 0) / clientSessionAvgs.length;
  }
  return {
    reaction: calcTimeMetric(list, 'reactionSec', TIMING_TARGETS.reaction),
    iteration: calcTimeMetric(list, 'iterationSec', TIMING_TARGETS.iteration),
    iterationCount: calcTimeMetric(list, 'iterationsCount'),
    solution: calcTimeMetric(list, 'solutionSec', TIMING_TARGETS.solution),
    clientResponse: {
      avg: clientResponseAvg,
      count: clientTotalCount || clientSessionAvgs.length,
      sessions: clientSessionCount,
    },
  };
}

/**
 * Несколько сотрудников в «Детализации по времени»: среднее время считается
 * как среднее между сотрудниками — сначала метрика по каждому сотруднику
 * отдельно, затем значения усредняются между сотрудниками (не по объединённой
 * выборке сессий). Для блока цели met/count суммируются по сотрудникам.
 */
function averageTimeMetricsByEmployees(metricsList) {
  const list = (metricsList || []).filter(Boolean);
  const aggregated = {};
  for (const key of TIME_METRIC_KEYS) {
    const entries = list.map((m) => m[key]).filter((m) => m && m.count > 0);
    if (!entries.length) {
      aggregated[key] = { count: 0, avg: null, median: null, max: null, met: 0, pct: null };
      continue;
    }
    const meanOf = (field) => {
      const vals = entries
        .map((m) => m[field])
        .filter((v) => v != null && Number.isFinite(Number(v)))
        .map(Number);
      return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    };
    const count = entries.reduce((sum, m) => sum + (Number(m.count) || 0), 0);
    const met = entries.reduce((sum, m) => sum + (Number(m.met) || 0), 0);
    aggregated[key] = {
      count,
      avg: meanOf('avg'),
      median: meanOf('median'),
      max: entries.reduce((mx, m) => Math.max(mx, Number(m.max) || 0), 0),
      met: entries[0].met != null ? met : null,
      pct: entries[0].pct != null && count > 0 ? Math.round((met / count) * 100) : null,
    };
  }
  const clientEntries = list
    .map((m) => m.clientResponse)
    .filter((c) => c && c.avg != null && Number.isFinite(Number(c.avg)));
  const clientResponse = {
    avg: clientEntries.length
      ? clientEntries.reduce((sum, c) => sum + Number(c.avg), 0) / clientEntries.length
      : null,
    count: clientEntries.reduce((sum, c) => sum + (Number(c.count) || 0), 0),
    sessions: clientEntries.reduce((sum, c) => sum + (Number(c.sessions) || 0), 0),
  };
  return { ...aggregated, clientResponse };
}

function GroupSelect({ value, groups, onChange, ariaLabel = 'Группа' }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const wrapRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const handleOutside = (event) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target)) {
        setOpen(false);
        setQuery('');
      }
    };
    const handleKey = (event) => {
      if (event.key === 'Escape') {
        setOpen(false);
        setQuery('');
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('click', handleOutside);
    document.addEventListener('touchstart', handleOutside, { passive: true });
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('click', handleOutside);
      document.removeEventListener('touchstart', handleOutside, { passive: true });
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  const options = useMemo(
    () => [{ value: '', label: 'Все группы' }, ...(groups || []).map((g) => ({ value: g, label: g }))],
    [groups],
  );
  const selectedLabel = value || 'Все группы';
  const q = query.trim().toLowerCase();
  const filtered = q
    ? options.filter((opt) => opt.label.toLowerCase().includes(q))
    : options;
  const choose = (next) => {
    onChange(next);
    setOpen(false);
    setQuery('');
  };

  return (
    <div className="combobox combobox-single" ref={wrapRef}>
      <input
        type="text"
        className="select combobox-input"
        value={open ? query : selectedLabel}
        placeholder={open ? 'Поиск по группе…' : 'Все группы'}
        title={selectedLabel}
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-autocomplete="list"
        autoComplete="off"
        onFocus={() => { setOpen(true); setQuery(''); }}
        onClick={() => { setOpen(true); setQuery(''); }}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            if (filtered.length === 1) choose(filtered[0].value);
          }
        }}
      />
      {open ? (
        <div className="combobox-list" role="listbox">
          {filtered.length ? filtered.map((opt) => {
            const checked = (value || '') === opt.value;
            return (
              <button
                type="button"
                key={opt.value || '__all__'}
                className={`combobox-option combobox-option-multi ${checked ? 'is-selected' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(opt.value)}
              >
                <span className={`combobox-check ${checked ? 'is-checked' : ''}`}>✓</span>
                <span>{opt.label}</span>
              </button>
            );
          }) : (
            <div className="combobox-empty">Ничего не найдено</div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function ScopeSelects({
  group, selectedEmployees, groups, employees, onGroupChange, onEmployeesChange,
}) {
  return (
    <>
      <div className="select-wrap select-wrap-compact scope-group-select">
        <GroupSelect
          value={group}
          groups={groups}
          onChange={onGroupChange}
          ariaLabel="Группа"
        />
      </div>
      <div className="select-wrap select-wrap-compact scope-employee-select">
        <EmployeeMultiSelect
          values={selectedEmployees}
          options={employees}
          onChange={onEmployeesChange}
        />
      </div>
    </>
  );
}

export default function ChatsPage({ dataset, chatsSync = null }) {
  const lastOpenedChat = useLastOpenedChat();
  const defaultLineKey = dataset.chats.line?.folder || dataset.chats.line?.key || 'channel,334073';
  // Мониторируемые чатовые линии из dataset (для загрузки/отчётов и привязки данных).
  // Подписи берём из общего каталога «Направление → Линия», чтобы значения
  // фильтров совпадали со «Сводкой».
  const chatLineOptions = useMemo(() => (
    dataset.chats.lines?.length
      ? dataset.chats.lines.map((line) => {
          const overview = getOverviewLineByChatKey(line.folder || line.key);
          return overview ? { ...line, label: overview.label } : line;
        })
      : [{
          key: defaultLineKey,
          folder: defaultLineKey,
          name: dataset.chats.line?.name || '1-я линия ЭДО',
          label: getOverviewLineByChatKey(defaultLineKey)?.label || dataset.chats.line?.name || '1-я линия ЭДО',
          channels: dataset.chats.line?.channels || [],
        }]
  ), [dataset, defaultLineKey]);

  // Фильтры «Направление → Линия» — тот же каталог и логика, что в «Сводке»
  // (src/lib/overviewScope.js). Старое сохранённое значение lineKey в виде
  // папки чатовой линии (`channel,...`) нормализуется в id линии каталога.
  const [directionRaw, setDirectionKey] = usePersistentState('chats.directionKey', 'edo');
  const directionId = normalizeDirectionId(directionRaw);
  const [lineRaw, setLineKey] = usePersistentState('chats.lineKey', null);
  const activeLineId = normalizeLineId(lineRaw, directionId);
  const activeLine = getOverviewLine(activeLineId);
  const availableLines = linesForDirection(directionId);
  const activeChatLineKey = activeLine.chatLineKey
    && chatLineOptions.some((line) => (line.folder || line.key) === activeLine.chatLineKey)
    ? activeLine.chatLineKey
    : null;
  const baseLineData = useMemo(() => {
    if (!activeChatLineKey) {
      return {
        line: { key: activeLine.id, name: activeLine.label, folder: '', channels: [] },
        days: [],
        operators: [],
        snapshots: [],
        handoffs: [],
        chatTimings: [],
        liveSnapshots: 0,
      };
    }
    if (activeChatLineKey === defaultLineKey) return dataset.chats;
    return dataset.chats.byLine?.[activeChatLineKey] || {
      line: { key: activeChatLineKey, name: activeLine.label, folder: activeChatLineKey, channels: [] },
      days: [],
      operators: [],
      snapshots: [],
      handoffs: [],
      chatTimings: [],
      liveSnapshots: 0,
    };
  }, [dataset, activeChatLineKey, activeLine, defaultLineKey]);
  const baseLatestDataDay = (baseLineData.days || []).at(-1) || '';

  const [chatRange, setChatRange] = usePersistentState('chats.range', null);
  const [group, setGroup] = usePersistentState('chats.group', '');
  const [selectedEmployees, setSelectedEmployees] = usePersistentState('chats.selectedEmployees', []);
  const [metrics, setMetrics] = usePersistentState('chats.metrics', DEFAULT_METRICS);
  const [topMode, setTopMode] = usePersistentState('chats.topMode', 'completed');
  const [detailStatus, setDetailStatus] = usePersistentState('chats.detailStatus', 'closed');
  const [expandedDetailChats, setExpandedDetailChats] = useState(() => new Set());
  const [timeFilters, setTimeFilters] = usePersistentState('chats.timeFilters', { reaction: '', iteration: '', solution: '' });
  const [timeSort, setTimeSort] = usePersistentState('chats.timeSort', { key: '', dir: '' });
  const [timeStatusFilter, setTimeStatusFilter] = usePersistentState('chats.timeStatusFilter', '');
  const [timeEmployeeFilter, setTimeEmployeeFilter] = usePersistentState('chats.timeEmployeeFilter', []);
  const [timeChatQuery, setTimeChatQuery] = usePersistentState('chats.timeChatQuery', '');
  const [detailChatQuery, setDetailChatQuery] = usePersistentState('chats.detailChatQuery', '');
  const [detailVisibleLimit, setDetailVisibleLimit] = useState(DETAIL_VISIBLE_INITIAL);
  const [timeVisibleLimit, setTimeVisibleLimit] = useState(TIME_VISIBLE_INITIAL);
  const [chartZoom, setChartZoom] = useState(1);
  const [chartPan, setChartPan] = useState(0.5);
  const [chartPanning, setChartPanning] = useState(false);
  const [chartTimeFrom, setChartTimeFrom] = usePersistentState('chats.chartTimeFrom', '');
  const [chartTimeTo, setChartTimeTo] = usePersistentState('chats.chartTimeTo', '');
  const [trendEnabled, setTrendEnabled] = usePersistentState('chats.trendEnabled', false);
  const chartBoxRef = useRef(null);
  const chartPanDragRef = useRef(null);
  const operatorsScrollRef = useRef(null);
  const prevLineRef = useRef(activeLineId);
  const [operatorsListMaxHeight, setOperatorsListMaxHeight] = useState(null);
  const [collectOpen, setCollectOpen] = useState(false);
  const [collectMode, setCollectMode] = useState('choose');
  const [uploadFile, setUploadFile] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [uploadResult, setUploadResult] = useState(null);
  const [uploadError, setUploadError] = useState(null);
  const [reportType, setReportType] = useState('main');
  const [reportPeriod, setReportPeriod] = useState('day');
  const [reportSelectedDay, setReportSelectedDay] = useState(null);
  const [reportLineKey, setReportLineKey] = useState(defaultLineKey);
  const [reportGroup, setReportGroup] = useState('');
  const [reportLoading, setReportLoading] = useState(false);
  const [reportResult, setReportResult] = useState(null);
  const [reportLinkCopied, setReportLinkCopied] = useState(null);
  const reportLinkTimer = useRef(null);
  const [reportError, setReportError] = useState(null);
  const [liveSlice, setLiveSlice] = useState(null);

  useEffect(() => {
    if (!collectOpen) return undefined;
    const onKey = (event) => {
      if (event.key === 'Escape' && !uploading && !reportLoading) setCollectOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [collectOpen, uploading, reportLoading]);

  // При смене линии сбрасываем фильтры сотрудников/групп и выбранный период,
  // чтобы все данные страницы относились только к выбранной линии. На первом
  // монтировании восстановленные из sessionStorage фильтры не трогаем.
  useEffect(() => {
    if (prevLineRef.current === activeLineId) return;
    prevLineRef.current = activeLineId;
    setGroup('');
    setSelectedEmployees([]);
    setDetailStatus('closed');
    setTimeFilters({ reaction: '', iteration: '', solution: '' });
    setTimeSort({ key: '', dir: '' });
    setTimeStatusFilter('');
    setTimeEmployeeFilter([]);
    setTimeChatQuery('');
    setDetailChatQuery('');
    setExpandedDetailChats(new Set());
    setChatRange(null);
  }, [activeLineId]);

  const restoredRange = chatRange
    && /^\d{4}-\d{2}-\d{2}$/.test(String(chatRange.start || ''))
    && /^\d{4}-\d{2}-\d{2}$/.test(String(chatRange.end || ''))
    && anchorToDay('day', chatRange.start)
    && anchorToDay('day', chatRange.end)
    ? chatRange
    : null;
  const todayDay = mskTodayDay();
  const defaultRangeDay = baseLatestDataDay && baseLatestDataDay >= todayDay
    ? baseLatestDataDay
    : todayDay;
  const rangeStart = restoredRange
    ? (restoredRange.start <= restoredRange.end ? restoredRange.start : restoredRange.end)
    : defaultRangeDay;
  const rangeEnd = restoredRange
    ? (restoredRange.start <= restoredRange.end ? restoredRange.end : restoredRange.start)
    : defaultRangeDay;
  const rangeDays = rangeDaysCount(rangeStart, rangeEnd);
  const isSingleDay = rangeStart === rangeEnd;
  const chartStepMinutes = isSingleDay ? 1 : chartStepMinutesForDays(rangeDays);
  const chartStepLabel = chartStepMinutes >= 1440
    ? '1 день'
    : chartStepMinutes >= 60 && chartStepMinutes % 60 === 0
      ? `${chartStepMinutes / 60} ч`
      : `${chartStepMinutes} мин`;

  // Закрытый период (день/неделя/месяц/год уже закончился): в KPI-карточках
  // оставляем только итоговые «Завершено» и «Возобновлено». Диаграмма
  // «Динамика показателей» продолжает показывать исторические метрики
  // («Новые», «В работе», «Неотвеченные», «Отвеченные» и др.) по срезам.
  const isClosedDay = rangeEnd < todayDay;

  // Свежий срез текущего дня запрашиваем только когда выбранный период его
  // включает (при смене линии/периода и при появлении нового фонового среза).
  // Исторические дни уже зафиксированы в dataset.json и не перезагружаются.
  const rangeIncludesToday = Boolean(activeChatLineKey)
    && rangeStart <= todayDay && rangeEnd >= todayDay;
  // Опрос /api/chats/live идёт по интервалу 15 с (как и фоновые срезы); отдельный
  // перезапуск эффекта на каждый новый snapshotTs давал лишние параллельные
  // запросы и повторный тяжёлый пересчёт среза на сервере.
  useEffect(() => {
    if (!rangeIncludesToday || !activeChatLineKey) {
      setLiveSlice(null);
      return undefined;
    }
    const controller = new AbortController();
    let cancelled = false;
    const fetchLive = async () => {
      try {
        const res = await fetch(
          `/api/chats/live?lineKey=${encodeURIComponent(activeChatLineKey)}&day=${encodeURIComponent(todayDay)}`,
          { cache: 'no-store', signal: controller.signal },
        );
        if (!res.ok) return;
        const json = await res.json().catch(() => null);
        if (cancelled || !json?.ok) return;
        setLiveSlice({
          lineKey: json.lineKey || activeChatLineKey,
          day: json.day || todayDay,
          lineData: json.lineData || null,
          fetchedAt: json.fetchedAt || null,
        });
      } catch {
        // оставляем предыдущий срез; следующий тик/смена периода повторит запрос
      }
    };
    fetchLive();
    const timer = setInterval(fetchLive, 15000);
    return () => {
      cancelled = true;
      controller.abort();
      clearInterval(timer);
    };
  }, [activeChatLineKey, rangeIncludesToday, todayDay]);

  const lineData = useMemo(() => {
    const base = baseLineData;
    const live = liveSlice?.lineData;
    if (!live || liveSlice.lineKey !== activeChatLineKey || liveSlice.day !== todayDay) {
      return base;
    }
    const snapshots = [
      ...(base.snapshots || []).filter((snap) => String(snap.day || '') !== todayDay),
      ...(live.snapshots || []),
    ].sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
    const chatTimings = [
      ...(base.chatTimings || []).filter((t) => String(t.day || '').slice(0, 10) !== todayDay),
      ...(live.chatTimings || []).filter((t) => String(t.day || '').slice(0, 10) === todayDay),
    ];
    const handoffs = [
      ...(base.handoffs || []).filter((h) => String(h.day || '').slice(0, 10) !== todayDay),
      ...(live.handoffs || []).filter((h) => String(h.day || '').slice(0, 10) === todayDay),
    ];
    const operatorMap = new Map();
    for (const op of base.operators || []) {
      const key = op.uuid || op.id || op.name;
      if (key) operatorMap.set(String(key), op);
    }
    for (const op of live.operators || []) {
      const key = op.uuid || op.id || op.name;
      if (key) operatorMap.set(String(key), { ...(operatorMap.get(String(key)) || {}), ...op });
    }
    const daysSet = new Set([...(base.days || []), ...(live.days || [])]);
    return {
      ...base,
      days: [...daysSet].sort(),
      snapshots,
      chatTimings,
      handoffs,
      operators: [...operatorMap.values()].sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ru')),
      lastSnapshotTs: live.lastSnapshotTs || base.lastSnapshotTs,
    };
  }, [baseLineData, liveSlice, activeChatLineKey, todayDay]);

  const days = lineData.days || [];
  const snapshots = lineData.snapshots || [];
  const handoffsAll = lineData.handoffs || [];
  const chatTimings = lineData.chatTimings || [];
  const lineName = activeLine?.label || dataset.chats.line?.name || '1-я линия ЭДО';
  const latestDataDay = days.at(-1) || baseLatestDataDay || todayDay;

  useEffect(() => {
    setDetailVisibleLimit(DETAIL_VISIBLE_INITIAL);
  }, [rangeStart, rangeEnd, group, selectedEmployees, detailStatus, detailChatQuery, activeLineId]);

  useEffect(() => {
    setTimeVisibleLimit(TIME_VISIBLE_INITIAL);
  }, [rangeStart, rangeEnd, group, selectedEmployees, timeFilters, timeStatusFilter, timeEmployeeFilter, timeChatQuery, activeLineId, timeSort?.key, timeSort?.dir]);

  const rangeLabel = isSingleDay ? fmtDayLabel(rangeStart) : fmtRange(rangeStart, rangeEnd);

  // Покрытие дней для календаря выбора периода. Для загруженных исторических
  // дней считаем часы покрытия по событиям таймингов (как в календаре МПСП,
  // с допуском на 1–3 «пустых» ночных часа), для живых/CSV срезов — по часам
  // наблюдавшихся срезов (день считается полным при покрытии ≥ 12 часов).
  const timingHoursByDay = useMemo(() => {
    const map = new Map();
    const stampKeys = [
      'createdAt', 'takenAt', 'answeredAt', 'closedAt', 'lastMessageAt', 'solutionAt',
      'reactionStartAt', 'lineArrivalAt', 'sessionStartAt', 'sessionStartRaw',
      'sessionEndAt', 'sessionEndRaw', 'segmentEndAt', 'segmentEndRaw', 'escalatedAt',
    ];
    for (const t of chatTimings || []) {
      for (const key of stampKeys) {
        const ms = parseTimingMs(t?.[key]);
        if (ms == null) continue;
        const msk = new Date(ms + 3 * 60 * 60 * 1000);
        const day = msk.toISOString().slice(0, 10);
        if (!map.has(day)) map.set(day, new Set());
        map.get(day).add(msk.getUTCHours());
      }
    }
    return map;
  }, [chatTimings]);
  const chatCoverageById = useMemo(() => {
    const map = new Map();
    for (const snap of snapshots) {
      const day = snap?.day;
      if (!day) continue;
      const prev = map.get(day) || {
        count: 0,
        live: 0,
        csv: 0,
        upload: 0,
        completeUpload: false,
        hours: new Set(),
      };
      prev.count += 1;
      if (snap.source === 'upload') {
        prev.upload += 1;
        if (snap.complete !== false) prev.completeUpload = true;
      } else {
        if (snap.source === 'live') prev.live += 1;
        else prev.csv += 1;
        const m = /^\d{4}-\d{2}-\d{2}[ T](\d{2}):/.exec(String(snap.ts || ''));
        if (m) prev.hours.add(Number(m[1]));
      }
      map.set(day, prev);
    }
    return map;
  }, [snapshots]);
  const chatDayStatus = (day) => {
    const info = chatCoverageById.get(day);
    if (!info) return 'none';
    const hasIntraday = info.live > 0 || info.csv > 0;
    if (hasIntraday) return info.hours.size >= 12 ? 'full' : 'partial';
    const uploadHours = timingHoursByDay.get(day);
    if (uploadHours?.size) {
      if (uploadHours.size < 12) return 'partial';
      const hasEvening = [20, 21, 22, 23].some((h) => uploadHours.has(h));
      const hasMorning = [0, 1, 2, 3, 4, 5, 6, 7].some((h) => uploadHours.has(h));
      if (uploadHours.size >= 16 && hasEvening && hasMorning) return 'full';
      return 'night_gap';
    }
    return info.completeUpload ? 'full' : 'partial';
  };
  const CHAT_STATUS_LABELS = {
    none: 'данных нет',
    partial: 'неполный день',
    night_gap: 'нет ночных данных 20–24, 0–8',
    full: 'данные за день',
  };
  const CHAT_CAL_LEGEND = [
    { status: 'none', label: 'нет данных' },
    { status: 'partial', label: 'неполный день' },
    { status: 'night_gap', label: 'нет ночных данных 20–24, 0–8' },
    { status: 'full', label: 'данные за день' },
  ];

  const nameToGroup = useMemo(() => {
    const map = new Map();
    for (const op of lineData.operators || []) {
      if (op.name && op.dept) map.set(op.name, op.dept);
    }
    for (const g of dataset.employees?.groups || []) {
      for (const emp of g.employees || []) {
        if (emp?.name && !map.has(emp.name)) map.set(emp.name, g.name);
      }
    }
    return map;
  }, [dataset, lineData]);

  // Группы/подразделения — по каталогу линий (overviewScope):
  // для 1л ЭДО только пять её групп, для 2л — профильные группы линии,
  // служебные и чужие подразделения в фильтр не попадают.
  const overviewLine = activeLine;
  const lineGroupValues = useMemo(
    () => (overviewLine?.groups?.length ? overviewLine.groups.map((g) => g.value) : null),
    [overviewLine],
  );
  const resolveLineGroup = (rawDept) => {
    const dept = String(rawDept || '').trim();
    if (!dept || !overviewLine?.groups?.length) return dept;
    const direct = overviewLine.groups.find((g) => g.value === dept || g.label === dept);
    if (direct) return direct.value;
    const alias = overviewLine.groups.find((g) => (
      (g.employeeDepts || []).includes(dept)
      || (g.eventDepts || []).includes(dept)
      || (g.employeeGroups || []).includes(dept)
    ));
    return alias ? alias.value : dept;
  };
  const groupOptions = useMemo(() => {
    if (lineGroupValues?.length) {
      return [...lineGroupValues].sort((a, b) => a.localeCompare(b, 'ru'));
    }
    const out = [];
    const seen = new Set();
    for (const op of lineData.operators || []) {
      const dept = op?.dept || nameToGroup.get(op?.name) || '';
      if (dept && !seen.has(dept)) {
        seen.add(dept);
        out.push(dept);
      }
    }
    return out.sort((a, b) => a.localeCompare(b, 'ru'));
  }, [lineGroupValues, lineData, nameToGroup]);

  useEffect(() => {
    if (group && groupOptions.length && !groupOptions.includes(group)) setGroup('');
  }, [group, groupOptions]);

  const employeeOptions = useMemo(() => {
    const names = new Set();
    for (const op of lineData.operators || []) {
      if (!op?.name) continue;
      const opGroup = resolveLineGroup(op.dept || nameToGroup.get(op.name) || '');
      if (group ? opGroup === group : groupOptions.includes(opGroup)) names.add(op.name);
    }
    for (const name of selectedEmployees) {
      if (name) names.add(name);
    }
    return [...names].sort((a, b) => a.localeCompare(b, 'ru'));
  }, [lineData, group, selectedEmployees, nameToGroup, groupOptions, overviewLine]);

  const reportLineData = useMemo(() => {
    if (reportLineKey === defaultLineKey) return dataset.chats || {};
    return dataset.chats.byLine?.[reportLineKey] || {};
  }, [dataset, reportLineKey, defaultLineKey]);
  const reportLineMeta = chatLineOptions.find((l) => l.folder === reportLineKey) || chatLineOptions[0];
  const reportLineName = reportLineMeta?.label || reportLineMeta?.name || '1-я линия ЭДО';
  const reportDays = reportLineData.days || [];
  const reportLatestDay = reportDays.at(-1) || latestDataDay;
  const reportEffectiveDay = reportSelectedDay
    && /^\d{4}-\d{2}-\d{2}$/.test(reportSelectedDay)
    && anchorToDay('day', reportSelectedDay)
    ? reportSelectedDay
    : reportLatestDay;
  const reportAnchor = anchorFromDay(reportPeriod, reportEffectiveDay);
  const reportRange = rangeForAnchor(reportPeriod, reportAnchor) || rangeForAnchor('day', reportLatestDay);
  const reportRangeStart = reportRange.start;
  const reportRangeEnd = reportRange.end;
  const reportRangeLabel = reportPeriod === 'day'
    ? fmtDayLabel(reportRangeStart)
    : reportPeriod === 'week'
      ? `${fmtDate(reportRangeStart)} — ${fmtDate(reportRangeEnd)}`
      : reportPeriod === 'month'
        ? monthLabelRu(reportRangeStart.slice(0, 7))
        : `${reportRangeStart.slice(0, 4)} год`;
  const reportPeriodOption = PERIOD_OPTIONS.find((p) => p.key === reportPeriod) || PERIOD_OPTIONS[0];
  const reportGroupOptions = useMemo(() => {
    const nameMap = new Map();
    for (const op of reportLineData.operators || []) {
      if (op?.name) nameMap.set(op.name, op.dept || nameToGroup.get(op.name) || '');
    }
    for (const t of reportLineData.chatTimings || []) {
      if (t?.operatorName) {
        const prev = nameMap.get(t.operatorName) || '';
        nameMap.set(t.operatorName, t.operatorDept || prev || nameToGroup.get(t.operatorName) || '');
      }
    }
    const set = new Set();
    for (const dept of nameMap.values()) {
      if (dept) set.add(dept);
    }
    return [...set].sort((a, b) => a.localeCompare(b, 'ru'));
  }, [reportLineData, nameToGroup]);
  const reportYearOptions = useMemo(() => {
    const set = new Set((reportDays || []).map((d) => String(d).slice(0, 4)).filter(Boolean));
    set.add(String(reportRangeStart).slice(0, 4));
    return [...set].sort().reverse();
  }, [reportDays, reportRangeStart]);

  const rowGroupOf = (row) => resolveLineGroup(row.dept || nameToGroup.get(row.op) || 'Без группы');

  const matchesEmployee = (name) => (
    selectedEmployees.length === 0 || selectedEmployees.includes(name)
  );
  const scopeFilterActive = Boolean(group) || selectedEmployees.length > 0;
  const employeeFilterLabel = selectedEmployees.length <= 2
    ? selectedEmployees.join(', ')
    : `${selectedEmployees.length} сотр.`;
  const scopeFilterLabel = [group, employeeFilterLabel].filter(Boolean).join(' / ');

  const rangeSnapshots = useMemo(
    () => snapshots.filter((s) => s.day >= rangeStart && s.day <= rangeEnd),
    [snapshots, rangeStart, rangeEnd],
  );

  const applyScopeToSnapshot = (snap) => {
    if (!snap) return snap;
    if (!group && selectedEmployees.length === 0) return snap;
    const rows = (snap.rows || []).filter((row) => (
      (!group || rowGroupOf(row) === group)
      && matchesEmployee(row.op)
    ));
    const totalsScoped = {
      ...snap.totals,
      unanswered: 0,
      answered: 0,
      inProgress: 0,
      completed: 0,
      alerts: 0,
      overdue: 0,
      flags: 0,
    };
    for (const row of rows) {
      totalsScoped.unanswered += Number(row.u) || 0;
      totalsScoped.answered += Number(row.a) || 0;
      totalsScoped.inProgress += Number(row.w) || 0;
      totalsScoped.completed += Number(row.c) || 0;
      totalsScoped.overdue += Number(row.overdue) || 0;
      if (row.alert) totalsScoped.alerts += 1;
      if (row.flag) totalsScoped.flags += 1;
    }
    return { ...snap, rows, totals: totalsScoped };
  };

  const scopedSnapshots = useMemo(
    () => rangeSnapshots.map((snap) => applyScopeToSnapshot(snap)),
    [rangeSnapshots, group, selectedEmployees, nameToGroup],
  );

  const latestSnap = scopedSnapshots.at(-1) || null;
  const latestRows = latestSnap?.rows || [];
  const totals = latestSnap?.totals || null;

  // «Завершено» за выбранный период: для одного дня — итог последнего среза,
  // для многодневного диапазона — сумма дневных максимумов completed (как в
  // сравнении с прошлым периодом), чтобы карточка не показывала только последний день.
  const completedForRange = useMemo(() => {
    if (rangeDays <= 1) return Number(latestSnap?.totals?.completed) || 0;
    const byDay = new Map();
    for (const snap of scopedSnapshots) {
      const val = Number(snap?.totals?.completed) || 0;
      const prev = byDay.get(snap.day);
      if (prev == null || val > prev) byDay.set(snap.day, val);
    }
    let sum = 0;
    for (const val of byDay.values()) sum += val;
    return sum;
  }, [rangeDays, latestSnap, scopedSnapshots]);

  const timingScopeMatches = (t) => {
    if (!group && selectedEmployees.length === 0) return true;
    const g = resolveLineGroup(t.operatorDept || nameToGroup.get(t.operatorName) || '');
    if (group && g !== group) return false;
    if (!matchesEmployee(t.operatorName)) return false;
    return true;
  };

  const prevRangeInfo = useMemo(() => {
    const prevEnd = addIsoDays(rangeStart, -1);
    const prevStart = addIsoDays(prevEnd, -(rangeDays - 1));
    const prevDateLabel = rangeDays > 1
      ? `${dayMonthLabel(prevStart)} — ${dayMonthLabel(prevEnd)}`
      : dayMonthLabel(prevEnd);
    return { start: prevStart, end: prevEnd, label: prevDateLabel, days: rangeDays };
  }, [rangeStart, rangeDays]);

  // Сравнение KPI с прошлым периодом (для закрытого дня и любого многодневного
  // диапазона): предыдущий период той же длины перед rangeStart; «Завершено» —
  // сумма максимумов за день, «Возобновлённые» — уникальные чаты по таймингам.
  const prevPeriodComparison = useMemo(() => {
    const { start: prevStart, end: prevEnd, label: prevDateLabel, days } = prevRangeInfo;
    const prevSnaps = (snapshots || []).filter((snap) => snap?.day >= prevStart && snap.day <= prevEnd);
    const inPrevRange = (t) => {
      const day = t.day || String(t.closedAt || t.takenAt || t.createdAt || '').slice(0, 10);
      return day >= prevStart && day <= prevEnd;
    };
    const prevResumedTimings = chatTimings.filter((t) => (
      t.resumed && inPrevRange(t) && timingScopeMatches(t)
    ));
    const hasPrevTimings = chatTimings.some((t) => inPrevRange(t) && timingScopeMatches(t));
    if (!prevSnaps.length && !prevResumedTimings.length && !hasPrevTimings) {
      return {
        available: false,
        mode: 'closed-period',
        days,
        prevDay: prevEnd,
        prevDateLabel,
        totals: {},
      };
    }
    const completedByDay = new Map();
    for (const snap of prevSnaps) {
      const scoped = applyScopeToSnapshot(snap);
      const val = Number(scoped?.totals?.completed) || 0;
      completedByDay.set(snap.day, Math.max(completedByDay.get(snap.day) ?? 0, val));
    }
    let completed = 0;
    for (const val of completedByDay.values()) completed += val;
    const resumedIds = new Set();
    for (const t of prevResumedTimings) {
      const rawTs = t.sessionStartRaw || t.takenAt || t.closedAt || t.lastMessageAt || '';
      resumedIds.add(String(t.id || rawTs));
    }
    return {
      available: true,
      mode: 'closed-period',
      days,
      prevDay: prevEnd,
      prevDateLabel,
      totals: { completed, resumed: resumedIds.size },
    };
  }, [snapshots, chatTimings, group, selectedEmployees, nameToGroup, prevRangeInfo]);

  // Текущий (незакрытый) день: сравнение с прошлым днём в то же время (±5 минут):
  // ближайший живой срез прошлого дня; если его нет — оценка по событиям чатов
  // (buildEventTimelineSnapshots с шагом 5 минут) или ближайший доступный срез.
  const prevDayComparison = useMemo(() => {
    if (isClosedDay) return prevPeriodComparison;
    if (!latestSnap) return null;
    const curMoment = parseSnapshotMoment(latestSnap);
    if (!curMoment) return null;
    const prevDay = addIsoDays(curMoment.day, -1);
    const prevDateLabel = dayMonthLabel(prevDay);
    const metricKeys = ['new', 'unanswered', 'answered', 'inProgress', 'completed', 'overdue'];
    const maxDiffSec = 5 * 60;
    let best = null;
    for (const snap of snapshots || []) {
      if (snap?.source !== 'live') continue;
      const moment = parseSnapshotMoment(snap);
      if (!moment || moment.day !== prevDay) continue;
      const diffSec = Math.abs(moment.seconds - curMoment.seconds);
      if (diffSec > maxDiffSec) continue;
      if (!best || diffSec < best.diffSec) best = { snap, moment, diffSec };
    }
    const prevDayTimings = chatTimings.filter((t) => {
      const rawTs = t.sessionStartRaw || t.takenAt || t.closedAt || t.lastMessageAt || t.createdAt || '';
      const day = t.day || String(rawTs).slice(0, 10);
      return day === prevDay && timingScopeMatches(t);
    });
    const resumedCountUpTo = (fullLabel) => {
      const cutoffMs = parseTimingMs(`${prevDay}T${fullLabel || '23:59:59'}+03:00`);
      const ids = new Set();
      for (const t of prevDayTimings) {
        if (!t.resumed) continue;
        const rawTs = t.sessionStartRaw || t.takenAt || t.closedAt || t.lastMessageAt || '';
        const ms = parseTimingMs(rawTs) ?? parseTimingMs(`${prevDay} 00:00:00`) ?? 0;
        if (cutoffMs != null && ms > cutoffMs) continue;
        ids.add(String(t.id || rawTs));
      }
      return ids.size;
    };
    const buildTotals = (snapTotals, resumed) => {
      const totals = {};
      for (const key of metricKeys) totals[key] = Number(snapTotals?.[key]) || 0;
      totals.resumed = Number(resumed) || 0;
      return totals;
    };

    if (best) {
      const scopedPrev = applyScopeToSnapshot(best.snap);
      const snapTotals = scopedPrev?.totals || best.snap.totals || {};
      return {
        available: true,
        basis: 'live',
        prevDay,
        prevDateLabel,
        timeLabel: curMoment.timeLabel,
        snapshotTimeLabel: best.moment.timeLabel,
        snapshotTs: best.snap.ts || '',
        samples: 1,
        totals: buildTotals(snapTotals, resumedCountUpTo(best.moment.fullLabel)),
      };
    }

    // Fallback 1: состояние прошлого дня в это же время по событиям чатов
    // (тайминги созданий/взятий/ответов/закрытий), шаг 5 минут.
    if (prevDayTimings.length) {
      const synthetic = buildEventTimelineSnapshots({ day: prevDay, timings: prevDayTimings, stepMinutes: 5 });
      let nearest = null;
      for (const snap of synthetic) {
        const moment = parseSnapshotMoment(snap);
        if (!moment) continue;
        const diffSec = Math.abs(moment.seconds - curMoment.seconds);
        if (!nearest || diffSec < nearest.diffSec) nearest = { snap, moment, diffSec };
      }
      if (nearest) {
        return {
          available: true,
          basis: 'events',
          prevDay,
          prevDateLabel,
          timeLabel: curMoment.timeLabel,
          snapshotTimeLabel: nearest.moment.timeLabel,
          snapshotTs: nearest.snap.ts || '',
          samples: 1,
          totals: buildTotals(nearest.snap.totals, resumedCountUpTo(nearest.moment.fullLabel)),
        };
      }
    }

    // Fallback 2: ближайший доступный срез прошлого дня (любой источник).
    let nearSnap = null;
    for (const snap of snapshots || []) {
      const moment = parseSnapshotMoment(snap);
      if (!moment || moment.day !== prevDay) continue;
      const diffSec = Math.abs(moment.seconds - curMoment.seconds);
      if (!nearSnap || diffSec < nearSnap.diffSec) nearSnap = { snap, moment, diffSec };
    }
    if (nearSnap) {
      const scopedPrev = applyScopeToSnapshot(nearSnap.snap);
      const snapTotals = scopedPrev?.totals || nearSnap.snap.totals || {};
      const resumed = prevDayTimings.length
        ? resumedCountUpTo(nearSnap.moment.fullLabel)
        : (Number(snapTotals.resumed) || 0);
      return {
        available: true,
        basis: 'nearest',
        prevDay,
        prevDateLabel,
        timeLabel: curMoment.timeLabel,
        snapshotTimeLabel: nearSnap.moment.timeLabel,
        snapshotTs: nearSnap.snap.ts || '',
        samples: 1,
        totals: buildTotals(snapTotals, resumed),
      };
    }

    return {
      available: false,
      prevDay,
      prevDateLabel,
      timeLabel: curMoment.timeLabel,
    };
  }, [isClosedDay, prevPeriodComparison, snapshots, latestSnap, group, selectedEmployees, nameToGroup, chatTimings]);

  const scopedTimings = useMemo(() => chatTimings.filter((t) => {
    const day = t.day || String(t.closedAt || t.takenAt || t.createdAt || '').slice(0, 10);
    if (!(day >= rangeStart && day <= rangeEnd)) return false;
    if (!group && selectedEmployees.length === 0) return true;
    const g = resolveLineGroup(t.operatorDept || nameToGroup.get(t.operatorName) || '');
    if (group && g !== group) return false;
    if (!matchesEmployee(t.operatorName)) return false;
    return true;
  }), [chatTimings, rangeStart, rangeEnd, group, selectedEmployees, nameToGroup, overviewLine]);

  // Возобновлённые чаты за период: уникальные чаты с повторными сессиями.
  const resumedChatsCount = useMemo(() => {
    const ids = new Set();
    for (const t of scopedTimings) {
      if (t.resumed) ids.add(String(t.id));
    }
    return ids.size;
  }, [scopedTimings]);

  // Данные для линии «Возобновлённые» в «Динамике показателей»: по дням —
  // уникальные чаты с возобновлением; для дня — количество возобновлённых
  // чатов в интервале между соседними срезами (без накопительного роста).
  const resumedByDay = useMemo(() => {
    const map = new Map();
    for (const t of scopedTimings) {
      if (!t.resumed) continue;
      const rawTs = t.sessionStartRaw || t.takenAt || t.closedAt || t.lastMessageAt || '';
      const day = t.day || String(rawTs).slice(0, 10);
      if (!day) continue;
      const ms = parseTimingMs(rawTs) ?? parseTimingMs(`${day} 00:00:00`) ?? 0;
      if (!map.has(day)) map.set(day, new Map());
      const dayMap = map.get(day);
      const id = String(t.id || rawTs);
      if (!dayMap.has(id) || ms < dayMap.get(id)) dayMap.set(id, ms);
    }
    return map;
  }, [scopedTimings]);

  // Для исторических дней, где есть только снимок печатной формы (без живых/CSV
  // срезов), строим внутридневную динамику по событиям таймингов чатов. Для
  // дней с фоновой выгрузкой живые срезы сохраняем как есть, а по событиям
  // заполняем только «дырки» — периоды дня без покрытия срезами (шаг 10 минут).
  const chartTimeline = useMemo(() => {
    const snapsByDay = new Map();
    for (const snap of scopedSnapshots) {
      const day = snap?.day;
      if (!day) continue;
      if (!snapsByDay.has(day)) snapsByDay.set(day, []);
      snapsByDay.get(day).push(snap);
    }
    const timingsByDay = new Map();
    for (const t of scopedTimings) {
      const day = t.day || String(t.closedAt || t.takenAt || t.createdAt || '').slice(0, 10);
      if (!day || day < rangeStart || day > rangeEnd) continue;
      if (!timingsByDay.has(day)) timingsByDay.set(day, []);
      timingsByDay.get(day).push(t);
    }
    const todayDay = mskTodayDay();
    const syntheticDays = [];
    const gapDays = [];
    const syntheticSnapshots = [];
    const gapSnapshots = [];
    const GAP_MIN_MS = 15 * 60 * 1000;
    for (const [day, daySnaps] of snapsByDay.entries()) {
      const dayTimings = timingsByDay.get(day) || [];
      if (!dayTimings.length) continue;
      const uploadOnly = daySnaps.length > 0 && daySnaps.every((snap) => snap.source === 'upload');
      if (uploadOnly) {
        const built = buildEventTimelineSnapshots({ day, timings: dayTimings, stepMinutes: 10 });
        if (!built.length) continue;
        syntheticDays.push(day);
        syntheticSnapshots.push(...built);
        continue;
      }
      const observed = daySnaps.filter((snap) => snap.source !== 'upload' && snap.source !== 'events');
      if (!observed.length) continue;
      const intervals = buildCoverageIntervals(observed, 15);
      if (!intervals.length) continue;
      const dayStartMs = Date.parse(`${day}T00:00:00+03:00`);
      const dayEndMs = Date.parse(`${day}T23:59:59+03:00`);
      const gaps = [];
      if (intervals[0].startMs - dayStartMs >= GAP_MIN_MS) {
        gaps.push({ startMs: dayStartMs - 1, endMs: intervals[0].startMs });
      }
      for (let i = 1; i < intervals.length; i += 1) {
        const gapStart = intervals[i - 1].endMs;
        const gapEnd = intervals[i].startMs;
        if (gapEnd - gapStart >= GAP_MIN_MS) gaps.push({ startMs: gapStart, endMs: gapEnd });
      }
      if (day < todayDay) {
        const gapStart = intervals[intervals.length - 1].endMs;
        if (dayEndMs - gapStart >= GAP_MIN_MS) gaps.push({ startMs: gapStart, endMs: dayEndMs + 1 });
      }
      if (!gaps.length) continue;
      const built = buildEventTimelineSnapshots({ day, timings: dayTimings, stepMinutes: 10 });
      if (!built.length) continue;
      const gapPoints = built.filter((snap) => {
        const ms = Date.parse(snap.iso || `${String(snap.ts || '').replace(' ', 'T')}+03:00`);
        if (!Number.isFinite(ms)) return false;
        return gaps.some((gap) => ms > gap.startMs && ms < gap.endMs);
      });
      if (!gapPoints.length) continue;
      gapDays.push(day);
      gapSnapshots.push(...gapPoints);
    }
    if (!syntheticDays.length && !gapDays.length) {
      return { snapshots: scopedSnapshots, eventDays: [], gapDays: [], stepMinutes: 10 };
    }
    const syntheticSet = new Set(syntheticDays);
    const gapSet = new Set(gapDays);
    const combined = [
      ...scopedSnapshots.filter((snap) => {
        if (syntheticSet.has(snap.day)) return false;
        if (gapSet.has(snap.day) && snap.source === 'upload') return false;
        return true;
      }),
      ...syntheticSnapshots,
      ...gapSnapshots,
    ].sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
    return {
      snapshots: combined,
      eventDays: syntheticDays.sort(),
      gapDays: gapDays.sort(),
      stepMinutes: 10,
    };
  }, [scopedSnapshots, scopedTimings, rangeStart, rangeEnd]);

  const eventTimelineDays = chartTimeline.eventDays;
  const eventTimelineActive = eventTimelineDays.length > 0;
  const gapTimelineDays = chartTimeline.gapDays;

  const chartSnapshots = useMemo(() => {
    const baseSnapshots = chartTimeline.snapshots;
    if (!metrics.includes('resumed')) return baseSnapshots;
    if (!isSingleDay) {
      return baseSnapshots.map((snap) => ({
        ...snap,
        totals: { ...(snap.totals || {}), resumed: 0 },
      }));
    }
    return baseSnapshots.map((snap, idx) => {
      const dayMap = resumedByDay.get(snap.day);
      let value = 0;
      if (dayMap && dayMap.size) {
        const snapMs = parseTimingMs(snap.iso || snap.ts);
        const prevSnap = idx > 0 && baseSnapshots[idx - 1]?.day === snap.day
          ? baseSnapshots[idx - 1]
          : null;
        const prevMs = prevSnap ? parseTimingMs(prevSnap.iso || prevSnap.ts) : null;
        for (const ms of dayMap.values()) {
          if (snapMs != null && ms <= snapMs && (prevMs == null || ms > prevMs)) value += 1;
        }
      }
      return { ...snap, totals: { ...(snap.totals || {}), resumed: value } };
    });
  }, [chartTimeline, resumedByDay, metrics, isSingleDay]);

  const series = useMemo(() => {
    const base = buildRangeSeries(chartSnapshots, rangeStart, rangeEnd, metrics);
    if (isSingleDay || !metrics.includes('resumed')) return base;
    // Для многодневного периода «Возобновлённые» раскладываем по тем же
    // временным интервалам, что и остальные метрики диаграммы.
    const counts = new Map();
    for (const [day, dayMap] of resumedByDay) {
      for (const ms of dayMap.values()) {
        const msk = new Date(Number(ms) + 3 * 60 * 60 * 1000);
        const minuteOfDay = msk.getUTCHours() * 60 + msk.getUTCMinutes();
        const bucketMinute = Math.floor(minuteOfDay / chartStepMinutes) * chartStepMinutes;
        const hh = String(Math.floor(bucketMinute / 60)).padStart(2, '0');
        const mm = String(bucketMinute % 60).padStart(2, '0');
        const key = `${day} ${hh}:${mm}`;
        counts.set(key, (counts.get(key) || 0) + 1);
      }
    }
    return base.map((row) => ({ ...row, resumed: counts.get(row.key) || 0 }));
  }, [chartSnapshots, rangeStart, rangeEnd, metrics, isSingleDay, chartStepMinutes, resumedByDay]);

  // Для дневного графика «Завершённые» — свечки вниз от линии «В работе»:
  // прозрачная база (в работе − закрыто за интервал) + видимая свечка высотой
  // в число закрытых чатов между соседними срезами.
  const chartData = useMemo(() => series.map((row) => {
    const work = Number(row.inProgress) || 0;
    const delta = Number(row.completedDelta) || 0;
    return {
      ...row,
      completedCandleBase: isSingleDay ? Math.max(0, work - delta) : 0,
      completedCandle: isSingleDay ? delta : 0,
    };
  }), [series, isSingleDay]);

  // Масштабирование «Динамики показателей»: временной интервал детализации
  // (время МСК) + окно из части точек и сдвиг по оси X. При увеличении
  // масштаба точки расходятся по ширине, ось Y пересчитывает диапазон по
  // видимому окну; сдвиг — перетаскиванием или ползунком.
  const chartTimeFilterActive = Boolean(chartTimeFrom || chartTimeTo);
  const chartFilteredData = useMemo(() => {
    if (!chartTimeFilterActive) return chartData;
    const fromMin = parseClockMinutes(chartTimeFrom);
    const toMin = parseClockMinutes(chartTimeTo);
    if (fromMin == null && toMin == null) return chartData;
    const startMin = fromMin ?? 0;
    const endMin = toMin ?? (23 * 60 + 59);
    const overnight = startMin > endMin;
    return chartData.filter((row) => {
      const minute = chartRowMinutesOfDay(row);
      if (minute == null) return false;
      return overnight
        ? (minute >= startMin || minute <= endMin)
        : (minute >= startMin && minute <= endMin);
    });
  }, [chartData, chartTimeFrom, chartTimeTo, chartTimeFilterActive]);
  const chartTimeWindowLabel = useMemo(() => {
    const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const fromMin = parseClockMinutes(chartTimeFrom);
    const toMin = parseClockMinutes(chartTimeTo);
    return {
      fromText: fromMin != null ? fmt(fromMin) : '00:00',
      toText: toMin != null ? fmt(toMin) : '23:59',
    };
  }, [chartTimeFrom, chartTimeTo]);
  const chartZoomAvailable = chartFilteredData.length >= 4;
  const chartWindow = useMemo(() => {
    const n = chartFilteredData.length;
    if (!n) return { data: [], start: 0, end: 0, count: 0 };
    if (chartZoom <= 1.001 || !chartZoomAvailable) return { data: chartFilteredData, start: 0, end: n, count: n };
    const count = Math.max(2, Math.min(n, Math.ceil(n / chartZoom)));
    const maxStart = Math.max(0, n - count);
    const start = Math.round(Math.min(1, Math.max(0, chartPan)) * maxStart);
    return { data: chartFilteredData.slice(start, start + count), start, end: start + count, count };
  }, [chartFilteredData, chartZoom, chartPan, chartZoomAvailable]);

  // Линия тренда «Динамики показателей»: линейная регрессия по каждой
  // выбранной линейной метрике (кроме «Завершённых» — они показаны барами/
  // свечами) на текущем видимом окне графика (с учётом фильтра времени и
  // масштабирования). Значения кладём в отдельные поля trend_<metric>.
  const trendData = useMemo(() => {
    const rows = chartWindow.data;
    const activeMetrics = (metrics || []).filter((m) => m !== 'completed');
    if (!trendEnabled || rows.length < 2 || !activeMetrics.length) {
      return { rows, metrics: [] };
    }
    const nextRows = rows.map((row) => ({ ...row }));
    const trendMetrics = [];
    for (const metric of activeMetrics) {
      const points = [];
      for (let i = 0; i < rows.length; i += 1) {
        const value = Number(rows[i]?.[metric]);
        if (Number.isFinite(value)) points.push([i, value]);
      }
      if (points.length < 2) continue;
      const n = points.length;
      const sumX = points.reduce((sum, [x]) => sum + x, 0);
      const sumY = points.reduce((sum, [, y]) => sum + y, 0);
      const sumXY = points.reduce((sum, [x, y]) => sum + x * y, 0);
      const sumXX = points.reduce((sum, [x]) => sum + x * x, 0);
      const denom = n * sumXX - sumX * sumX;
      const slope = Math.abs(denom) > 1e-9 ? (n * sumXY - sumX * sumY) / denom : 0;
      const intercept = (sumY - slope * sumX) / n;
      for (let i = 0; i < rows.length; i += 1) {
        nextRows[i][`trend_${metric}`] = slope * i + intercept;
      }
      trendMetrics.push(metric);
    }
    return { rows: nextRows, metrics: trendMetrics };
  }, [trendEnabled, chartWindow.data, metrics]);

  useEffect(() => {
    setChartZoom(1);
    setChartPan(0.5);
    setChartPanning(false);
    chartPanDragRef.current = null;
  }, [activeLineId, rangeStart, rangeEnd]);

  useEffect(() => {
    setChartZoom(1);
    setChartPan(0.5);
    setChartPanning(false);
    chartPanDragRef.current = null;
  }, [chartTimeFrom, chartTimeTo]);

  useEffect(() => {
    if (chartZoom <= 1) setChartPan(0.5);
  }, [chartZoom]);

  useEffect(() => {
    const el = chartBoxRef.current;
    if (!el) return undefined;
    const onWheel = (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      setChartZoom((z) => stepChartZoom(z, e.deltaY < 0 ? 1 : -1));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [chartFilteredData.length]);

  const canZoomIn = chartZoomAvailable && chartZoom < CHART_ZOOM_LEVELS[CHART_ZOOM_LEVELS.length - 1] - 0.001;
  const canZoomOut = chartZoomAvailable && chartZoom > 1.001;
  const zoomChartIn = () => {
    if (!chartZoomAvailable) return;
    setChartZoom((z) => stepChartZoom(z, 1));
  };
  const zoomChartOut = () => {
    if (!chartZoomAvailable) return;
    setChartZoom((z) => stepChartZoom(z, -1));
  };
  const resetChartZoom = () => {
    setChartZoom(1);
    setChartPan(0.5);
    setChartPanning(false);
    chartPanDragRef.current = null;
  };
  const handleChartPointerDown = (e) => {
    if (chartZoom <= 1 || !chartZoomAvailable || e.button !== 0 || e.pointerType === 'touch') return;
    const el = e.currentTarget;
    try { el.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
    chartPanDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startPan: chartPan,
      width: chartBoxRef.current?.clientWidth || 600,
    };
    setChartPanning(true);
    e.preventDefault();
  };
  const handleChartPointerMove = (e) => {
    const drag = chartPanDragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const usable = Math.max(140, drag.width - 86);
    const nextPan = Math.min(1, Math.max(0, drag.startPan - dx / usable));
    setChartPan(nextPan);
  };
  const endChartPan = (e) => {
    const drag = chartPanDragRef.current;
    if (!drag) return;
    chartPanDragRef.current = null;
    setChartPanning(false);
    try {
      if (e?.pointerId != null) e.currentTarget?.releasePointerCapture?.(e.pointerId);
    } catch { /* ignore */ }
  };

  // Легенда под графиком «Динамика показателей»: короткий формат «Беляков А.».
  // При выборе «Все сотрудники» (без группы и конкретных сотрудников) не показывается;
  // детализация появляется при выборе группы или отмеченных сотрудников.
  const employeeLegend = useMemo(() => {
    if (!group && selectedEmployees.length === 0) return [];
    const names = new Set();
    for (const snap of scopedSnapshots) {
      for (const row of snap.rows || []) {
        if (row.op) names.add(row.op);
      }
    }
    return [...names]
      .sort((a, b) => a.localeCompare(b, 'ru'))
      .map((name) => ({ full: name, short: shortPersonName(name) }));
  }, [scopedSnapshots, group, selectedEmployees]);

  const scopedHandoffs = useMemo(() => handoffsAll.filter((h) => {
    if (!(h.day >= rangeStart && h.day <= rangeEnd)) return false;
    if (!group && selectedEmployees.length === 0) return true;
    const match = (name, dept) => (
      (!group || resolveLineGroup(dept || nameToGroup.get(name) || '') === group)
      && matchesEmployee(name)
    );
    if (h.kind === 'return') return match(h.fromName, h.fromDept);
    if (h.kind === 'transfer') {
      return match(h.fromName, h.fromDept) || match(h.toName, h.toDept);
    }
    if (h.kind === 'retake') {
      return match(h.toName, h.toDept) || match(h.fromName, h.fromDept);
    }
    if (h.kind === 'resume') {
      return match(h.fromName, h.fromDept) || match(h.toName, h.toDept);
    }
    return true;
  }), [handoffsAll, rangeStart, rangeEnd, group, selectedEmployees, nameToGroup]);

  // У чата может быть несколько событий (сегментов): передача от одного
  // сотрудника другому и/или возобновление после закрытия.
  const timingsById = useMemo(() => {
    const map = new Map();
    for (const t of chatTimings) {
      const id = String(t.id);
      if (!map.has(id)) map.set(id, []);
      map.get(id).push(t);
    }
    return map;
  }, [chatTimings]);

  const findTimingForDetail = (item, list) => (
    list.find((t) => t.status === 'closed' && item.closedAt && t.closedAt === item.closedAt)
    || list.find((t) => t.status === 'closed' && (!item.operatorUuid || t.operatorUuid === item.operatorUuid))
    || list.find((t) => t.status === 'closed')
    || list[0]
    || null
  );

  const timeEmployeeOptions = useMemo(() => {
    const names = new Set();
    for (const t of chatTimings) {
      if (t?.operatorName) names.add(t.operatorName);
    }
    for (const name of timeEmployeeFilter) {
      if (name) names.add(name);
    }
    return [...names].sort((a, b) => a.localeCompare(b, 'ru'));
  }, [chatTimings, timeEmployeeFilter]);

  // Карточки времени: при выборе сотрудника(ов) в «Детализации по времени»
  // показывается время выбранного сотрудника, а для нескольких — среднее между
  // сотрудниками (сначала метрика по каждому, затем среднее значений).
  const timeMetrics = useMemo(() => {
    const selected = timeEmployeeFilter.filter(Boolean);
    if (selected.length === 0) {
      return { ...calcTimeMetrics(scopedTimings), selectedCount: 0, multi: false };
    }
    if (selected.length === 1) {
      const list = scopedTimings.filter((t) => t.operatorName === selected[0]);
      return { ...calcTimeMetrics(list), selectedCount: 1, multi: false };
    }
    const perEmployee = selected.map((name) => calcTimeMetrics(
      scopedTimings.filter((t) => t.operatorName === name),
    ));
    return {
      ...averageTimeMetricsByEmployees(perEmployee),
      selectedCount: selected.length,
      multi: true,
    };
  }, [scopedTimings, timeEmployeeFilter]);
  const timeHint = (metric) => {
    if (!metric.count) return 'нет данных за период';
    if (timeMetrics.multi) return `среднее по ${timeMetrics.selectedCount} сотр.`;
    return `медиана ${fmtDuration(metric.median)}`;
  };

  // События «Передач и возобновлений» по чатам для бейджей в «Статусе»
  // «Детализации по времени» и «Детализации чатов». Возобновление в этих
  // таблицах уже показывается отдельным бейджем «Возобновлён», поэтому
  // resume сюда не включаем.
  const handoffsByChat = useMemo(() => {
    const map = new Map();
    for (const h of scopedHandoffs) {
      if (!h || !h.kind || h.kind === 'resume') continue;
      const key = String(h.chatId || '');
      if (!key) continue;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(h);
    }
    for (const list of map.values()) {
      list.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
    }
    return map;
  }, [scopedHandoffs]);

  const activeTimeSortKey = timeSort && TIME_SORT_COLUMNS[timeSort.key] ? timeSort.key : '';
  const activeTimeSortDir = activeTimeSortKey && (timeSort.dir === 'asc' || timeSort.dir === 'desc') ? timeSort.dir : '';

  const timeFiltered = useMemo(() => {
    const matches = (value, mode, limit) => {
      if (!mode) return true;
      if (value == null || !Number.isFinite(Number(value))) return false;
      const v = Number(value);
      return mode === 'yes' ? v <= limit : v > limit;
    };
    const rawQuery = timeChatQuery.trim().toLowerCase();
    const uuidQuery = parseUuidFromQuery(timeChatQuery);
    return scopedTimings.filter((t) => {
      if (!matches(t.reactionSec, timeFilters.reaction, TIMING_TARGETS.reaction)) return false;
      if (!matches(t.iterationSec, timeFilters.iteration, TIMING_TARGETS.iteration)) return false;
      if (!matches(t.solutionSec, timeFilters.solution, TIMING_TARGETS.solution)) return false;
      if (timeStatusFilter) {
        if (timeStatusFilter === 'resumed') {
          if (!t.resumed) return false;
        } else if (HANDOFF_STATUS_LABELS[timeStatusFilter]) {
          const badges = handoffBadgesForTiming(t, handoffsByChat.get(String(t.id)) || []);
          const expectedLabel = HANDOFF_STATUS_LABELS[timeStatusFilter];
          if (!badges.some((badge) => badge.label === expectedLabel)) return false;
        } else if (String(t.status || '') !== timeStatusFilter) {
          return false;
        }
      }
      if (timeEmployeeFilter.length && !timeEmployeeFilter.includes(t.operatorName)) return false;
      if (rawQuery) {
        const uuid = String(t.uuid || '').toLowerCase();
        const id = String(t.id || '').toLowerCase();
        if (uuidQuery) {
          if (!uuid.includes(uuidQuery)) return false;
        } else if (!uuid.includes(rawQuery) && !id.includes(rawQuery)) {
          return false;
        }
      }
      return true;
    });
  }, [scopedTimings, timeFilters, timeStatusFilter, timeEmployeeFilter, timeChatQuery, handoffsByChat]);

  const timeSorted = useMemo(() => {
    if (!activeTimeSortKey || !activeTimeSortDir) return timeFiltered;
    const accessor = TIME_SORT_COLUMNS[activeTimeSortKey];
    const direction = activeTimeSortDir === 'asc' ? 1 : -1;
    return timeFiltered
      .map((t, index) => ({ t, index, value: accessor(t) }))
      .sort((a, b) => {
        const aMissing = a.value == null;
        const bMissing = b.value == null;
        if (aMissing || bMissing) {
          if (aMissing && bMissing) return a.index - b.index;
          return aMissing ? 1 : -1;
        }
        const diff = (a.value - b.value) * direction;
        return diff !== 0 ? diff : a.index - b.index;
      })
      .map((entry) => entry.t);
  }, [timeFiltered, activeTimeSortKey, activeTimeSortDir]);

  const timeFilteredVisible = useMemo(
    () => timeSorted.slice(0, timeVisibleLimit),
    [timeSorted, timeVisibleLimit],
  );

  const handleTimeSort = (key) => {
    setTimeSort((prev) => {
      const prevKey = prev && TIME_SORT_COLUMNS[prev.key] ? prev.key : '';
      const prevDir = prevKey && (prev.dir === 'asc' || prev.dir === 'desc') ? prev.dir : '';
      if (prevKey !== key) return { key, dir: 'desc' };
      if (prevDir === 'desc') return { key, dir: 'asc' };
      return { key: '', dir: '' };
    });
  };

  const renderTimeSortHeader = (key, label, title) => {
    const isActive = activeTimeSortKey === key && activeTimeSortDir;
    const hint = isActive === 'desc'
      ? 'Сортировка по убыванию — нажмите для возрастания'
      : isActive === 'asc'
        ? 'Сортировка по возрастанию — нажмите, чтобы убрать сортировку'
        : 'Нажмите для сортировки по убыванию';
    return (
      <th
        className="num time-detail-sort-th"
        aria-sort={isActive === 'desc' ? 'descending' : isActive === 'asc' ? 'ascending' : 'none'}
      >
        <button
          type="button"
          className={`time-detail-sort-btn${isActive ? ' is-active' : ''}`}
          onClick={() => handleTimeSort(key)}
          title={`${title ? `${title}. ` : ''}${hint}`}
        >
          <span>{label}</span>
          <ChevronDown
            size={13}
            strokeWidth={2.4}
            aria-hidden="true"
            className={`time-detail-sort-icon${isActive === 'asc' ? ' is-asc' : ''}`}
          />
        </button>
      </th>
    );
  };

  const scopedLiveSnapshots = useMemo(
    () => scopedSnapshots.filter((s) => s.source === 'live'),
    [scopedSnapshots],
  );

  const operatorDay = useMemo(
    () => summarizeOperatorDay(scopedLiveSnapshots, scopedHandoffs, null),
    [scopedLiveSnapshots, scopedHandoffs],
  );

  const operatorRows = useMemo(() => {
    const byKey = new Map(operatorDay.map((e) => [e.key, e]));
    const byName = new Map(operatorDay.map((e) => [e.op, e]));
    const momentMs = snapshotMomentMs(latestSnap);
    // В «Операторах онлайн» показываем только тех, у кого идёт рабочая смена
    // (есть активные чаты/счётчики). Закончившие смену сотрудники с одними
    // «Завершёнными» за день остаются в истории/деталях, но не в этом виджете.
    // Список «Чаты в работе» дополнительно сверяем с таймингами: закрытые
    // сотрудником и переданные на 2л чаты не должны висеть как активные.
    return latestRows
      .map((o) => {
        const rawChats = Array.isArray(o.chats) ? o.chats.map(String) : [];
        const detailsById = new Map((o.chatDetails || []).map((c) => [String(c.id), c]));
        const sourceIds = rawChats.length
          ? rawChats
          : (o.chatDetails || []).map((c) => String(c.id)).filter(Boolean);
        const activeIds = sourceIds.filter((id) => (
          isChatActiveAtSnapshot(detailsById.get(id) || { id }, momentMs, timingsById)
        ));
        const activeDetails = (o.chatDetails || []).filter((chat) => (
          isChatActiveAtSnapshot(chat, momentMs, timingsById)
        ));
        const dropped = sourceIds.length - activeIds.length;
        const nextW = sourceIds.length && dropped > 0
          ? Math.min(Number(o.w) || 0, activeIds.length)
          : (Number(o.w) || 0);
        return { ...o, chats: activeIds, chatDetails: activeDetails, w: nextW };
      })
      .filter(isOperatorActiveInSlice)
      .map((o) => {
        const stat = (o.uuid && byKey.get(o.uuid)) || byName.get(o.op) || emptyStat(o.op, o.uuid);
        return { ...o, stat, groupName: rowGroupOf(o) };
      });
  }, [latestRows, operatorDay, nameToGroup, latestSnap, timingsById]);

  // «Операторы онлайн»: высота списка подстраивается под число строк, но не
  // больше 5 строк — при большем числе операторов список скроллится, а высота
  // остаётся по первым пяти строкам. Высоту первых 5 строк измеряем по факту,
  // чтобы строки с переносами не обрезались.
  useLayoutEffect(() => {
    const wrap = operatorsScrollRef.current;
    if (!wrap) return undefined;
    const measure = () => {
      const head = wrap.querySelector('thead');
      const rows = [...wrap.querySelectorAll('tbody tr')];
      const headH = head ? head.getBoundingClientRect().height : 0;
      const visibleRows = rows.slice(0, 5);
      const rowsH = visibleRows.reduce((sum, row) => sum + row.getBoundingClientRect().height, 0);
      if (!headH || !visibleRows.length) {
        setOperatorsListMaxHeight(null);
        return;
      }
      const next = rows.length > 5 ? `${Math.ceil(headH + rowsH)}px` : null;
      setOperatorsListMaxHeight((prev) => (prev === next ? prev : next));
    };
    measure();
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    ro?.observe(wrap);
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(raf);
      if (ro) ro.disconnect();
      window.removeEventListener('resize', schedule);
    };
  }, [operatorRows]);

  // «Топ операторов → Завершено»: общий срез по числу завершённых чатов на
  // сотрудника за выбранный период (сумма дневных максимумов row.c по дням
  // диапазона с учётом группы/сотрудников), а не только последний день.
  const topCompletedOperators = useMemo(() => {
    const byDay = new Map();
    for (const snap of scopedSnapshots) {
      const dayKey = snap?.day || '';
      if (!dayKey) continue;
      let dayMap = byDay.get(dayKey);
      if (!dayMap) {
        dayMap = new Map();
        byDay.set(dayKey, dayMap);
      }
      for (const row of snap.rows || []) {
        const key = String(row.op || row.uuid || '').trim();
        if (!key) continue;
        const val = Number(row.c) || 0;
        const prev = dayMap.get(key);
        if (!prev || val > prev.value) dayMap.set(key, { name: row.op || key, value: val });
      }
    }
    const totals = new Map();
    for (const dayMap of byDay.values()) {
      for (const [key, entry] of dayMap) {
        const prev = totals.get(key);
        if (prev) prev.value += entry.value;
        else totals.set(key, { name: entry.name, value: entry.value });
      }
    }
    return [...totals.values()]
      .sort((a, b) => b.value - a.value || String(a.name).localeCompare(String(b.name), 'ru'))
      .slice(0, TOP_LIMIT)
      .map((entry) => ({ name: entry.name, value: entry.value }));
  }, [scopedSnapshots]);

  // «Топ операторов → Ср. в работе»: среднее число чатов «В работе» по живым
  // фоновым срезам за период (operatorDay). Сотрудники без живых срезов
  // (только события передач/возвратов, без polls) на график не попадают.
  const topWorkloadOperators = useMemo(() => {
    return (operatorDay || [])
      .filter((entry) => Number(entry.polls) > 0 && Number.isFinite(Number(entry.avgWork)))
      .sort((a, b) => (b.avgWork || 0) - (a.avgWork || 0) || (b.maxWork || 0) - (a.maxWork || 0))
      .slice(0, TOP_LIMIT)
      .map((entry) => ({
        name: entry.op || entry.key,
        value: Number((entry.avgWork || 0).toFixed(2)),
      }));
  }, [operatorDay]);

  const topOperators = topMode === 'workload' ? topWorkloadOperators : topCompletedOperators;

  // Детализация чатов: собираем чаты из последнего среза выбранного периода
  // (активные из chatDetails, очередь из queueChats, завершённые из closedChats).
  // У последнего среза каждого дня списки чатов сохраняются в dataset.json; если
  // их всё же нет (старые/усечённые срезы), как и для исторических загрузок,
  // детализация строится из таймингов чатов.
  const detailItemsAll = useMemo(() => {
    if (!latestSnap) return [];
    const items = [];
    const snapHasDetailLists = (snap) => Boolean(
      (snap?.queueChats || []).length
      || (snap?.rows || []).some((row) => (
        (row?.chatDetails?.length || 0) > 0 || (row?.closedChats?.length || 0) > 0
      )),
    );
    const baseFromRow = (row) => ({
      operatorUuid: row.uuid || null,
      operatorName: row.op,
      operatorDept: row.dept || '',
      operatorGroup: row.dept || nameToGroup.get(row.op) || '',
    });
    const activeItemFromChat = (chat, base) => {
      const computedStatus = chat.parent === 'queue'
        ? 'new'
        : chat.parent === 'unanswered'
          ? 'unanswered'
          : chat.parent === 'answered'
            ? 'answered'
            : (chat.answer ? 'answered' : 'unanswered');
      return {
        ...chat,
        ...base,
        status: chat.resolvedStatus || computedStatus,
        time: chat.takenAt || chat.lastMessageAt || chat.createdAt || '',
      };
    };
    const closedItemFromChat = (chat, base) => ({
      ...chat,
      ...base,
      status: 'closed',
      time: chat.closedAt || '',
    });
    const queueItemFromChat = (chat) => ({
      ...chat,
      status: 'new',
      operatorUuid: null,
      operatorName: '',
      operatorDept: '',
      operatorGroup: '',
      time: chat.createdAt || chat.lastMessageAt || '',
    });
    const appendTimingItems = (timings) => {
      // Историческая загрузка или срез без списков чатов: «Детализация по
      // времени» и «Детализация чатов» строятся из одних и тех же таймингов.
      const byChat = new Map();
      for (const t of timings) {
        if (!t) continue;
        const id = String(t.id || t.uuid || t.key || '');
        if (!id) continue;
        const prev = byChat.get(id);
        const rank = (timing) => (timing?.status === 'closed' ? 2 : 1);
        if (!prev || rank(t) >= rank(prev)) byChat.set(id, t);
      }
      for (const t of byChat.values()) {
        const timingStatus = String(t.status || '');
        const status = timingStatus === 'closed'
          ? 'closed'
          : timingStatus === 'transferred'
            ? 'transferred'
            : timingStatus === 'answered'
              ? 'answered'
              : timingStatus === 'new'
                ? 'new'
                : (timingStatus || 'closed');
        const time = t.closedAt
          || (status === 'transferred'
            ? (t.sessionEndRaw || t.escalatedAt || t.solutionAt || t.lastMessageAt)
            : null)
          || t.sessionEndRaw
          || t.segmentEndRaw
          || t.answeredAt
          || t.takenAt
          || t.lastMessageAt
          || t.createdAt
          || '';
        items.push({
          id: String(t.id || ''),
          uuid: t.uuid || '',
          client: t.client || '',
          counterparty: t.counterparty || '',
          channel: t.channel || '',
          createdAt: t.createdAt || null,
          takenAt: t.takenAt || null,
          closedAt: t.closedAt || null,
          lastMessageAt: t.lastMessageAt || null,
          status,
          time,
          operatorUuid: t.operatorUuid || null,
          operatorName: t.operatorName || '',
          operatorDept: t.operatorDept || '',
          operatorGroup: t.operatorDept || nameToGroup.get(t.operatorName) || '',
        });
      }
    };
    const useTimingsForDetail = rangeDays <= 1
      && scopedTimings.length > 0
      && (latestSnap.source === 'upload' || !snapHasDetailLists(latestSnap));
    if (useTimingsForDetail) {
      appendTimingItems(scopedTimings);
    } else if (rangeDays > 1) {
      // Многодневный период: собираем чаты из срезов детализации каждого дня
      // (в dataset.json полные списки queueChats/chatDetails/closedChats хранятся
      // у последнего среза каждого дня), а не только из последнего дня.
      const detailSnaps = scopedSnapshots
        .filter((snap) => snapHasDetailLists(snap))
        .sort((a, b) => (
          String(a.day || '').localeCompare(String(b.day || ''))
          || String(a.ts || '').localeCompare(String(b.ts || ''))
        ));
      if (detailSnaps.length) {
        const byId = new Map();
        const put = (id, item) => {
          if (id == null || id === '') return;
          const key = String(id);
          byId.set(key, { ...(byId.get(key) || {}), ...item, id: key });
        };
        for (const snap of detailSnaps) {
          for (const row of snap.rows || []) {
            const base = baseFromRow(row);
            for (const chat of row.closedChats || []) {
              const closedDay = String(chat.closedAt || '').slice(0, 10);
              if (chat.closedAt && (closedDay < rangeStart || closedDay > rangeEnd)) continue;
              put(chat.id, closedItemFromChat(chat, base));
            }
          }
        }
        // Текущее состояние активных чатов и очереди — из самого свежего среза
        // периода; оно перекрывает более ранний статус закрытых чатов (например,
        // если чат переоткрыли).
        const latestDetailSnap = detailSnaps.find((snap) => snap === latestSnap)
          || detailSnaps[detailSnaps.length - 1];
        if (!group && selectedEmployees.length === 0) {
          for (const chat of latestDetailSnap.queueChats || []) {
            put(chat.id, queueItemFromChat(chat));
          }
        }
        for (const row of latestDetailSnap.rows || []) {
          const base = baseFromRow(row);
          for (const chat of row.chatDetails || []) {
            put(chat.id, activeItemFromChat(chat, base));
          }
        }
        items.push(...byId.values());
      } else {
        // Списков детализации нет ни за один день — строим из таймингов периода.
        appendTimingItems(scopedTimings);
      }
    } else {
      // Один живой день: как и раньше, последний срез + активные/закрытые списки.
      if (!group && selectedEmployees.length === 0) {
        for (const chat of latestSnap.queueChats || []) items.push(queueItemFromChat(chat));
      }
      for (const row of latestRows) {
        const base = baseFromRow(row);
        for (const chat of row.chatDetails || []) items.push(activeItemFromChat(chat, base));
        for (const chat of row.closedChats || []) {
          const closedDay = String(chat.closedAt || '').slice(0, 10);
          if (chat.closedAt && (closedDay < rangeStart || closedDay > rangeEnd)) continue;
          items.push(closedItemFromChat(chat, base));
        }
      }
    }
    // Если чат возобновлялся (несколько сессий), в списке оставляем одну строку
    // первой сессии с пометкой «Возобновлён»; остальные сессии доступны в раскрытии.
    const personScoped = Boolean(group) || selectedEmployees.length > 0;
    return items.map((item) => {
      const list = timingsById.get(String(item.id)) || [];
      const sorted = [...list].sort(compareTimingSessions);
      const sessionNumbers = new Set(sorted.map((t) => Number(t.session) || 1));
      const hasResume = sorted.some((t) => Boolean(t.resumed))
        || (sorted.length > 1 && sessionNumbers.size > 1);
      if (!hasResume) {
        return { ...item, sessionTimings: sorted, hasResume: false };
      }
      if (item.status !== 'closed') {
        // Активный (возобновлённый) чат: строка остаётся за текущим сотрудником,
        // но раскрытие показывает все сессии консультации.
        const activeTiming = sorted.find((t) => t.status !== 'closed' && t.status !== 'transferred')
          || sorted[sorted.length - 1];
        return {
          ...item,
          hasResume: true,
          primaryTimingKey: activeTiming?.key || null,
          sessionTimings: sorted,
          sessionCount: Math.max(1, sessionNumbers.size),
        };
      }
      // При фильтре по сотруднику/группе строка представляет именно этого
      // сотрудника — показываем его сегмент (например, «0 с, не ответил»),
      // но чат всё равно свёрнут в одну строку с раскрытием всех сессий.
      const rowOp = String(item.operatorUuid || '').toLowerCase();
      const ownTiming = personScoped && rowOp
        ? (sorted.find((t) => String(t.operatorUuid || '').toLowerCase() === rowOp && t.status === 'closed')
          || sorted.find((t) => String(t.operatorUuid || '').toLowerCase() === rowOp))
        : null;
      if (ownTiming) {
        return {
          ...item,
          time: ownTiming.closedAt || ownTiming.segmentEndRaw || ownTiming.takenAt || item.time,
          hasResume: true,
          primaryTimingKey: ownTiming.key || null,
          sessionTimings: sorted,
          sessionCount: Math.max(1, sessionNumbers.size),
        };
      }
      const first = sorted[0];
      return {
        ...item,
        operatorUuid: first.operatorUuid || item.operatorUuid,
        operatorName: first.operatorName || item.operatorName,
        operatorDept: first.operatorDept || item.operatorDept,
        operatorGroup: first.operatorDept || item.operatorGroup,
        // Статус верхнеуровневой строки — статус самого чата (завершён), даже
        // если первая сессия закончилась передачей в другую линию/очередь.
        status: item.status,
        time: first.closedAt || first.sessionEndRaw || first.segmentEndRaw || first.takenAt || item.time,
        hasResume: true,
        primaryTimingKey: first.key || null,
        sessionTimings: sorted,
        sessionCount: Math.max(1, sessionNumbers.size),
      };
    });
  }, [latestSnap, latestRows, scopedSnapshots, scopedTimings, group, selectedEmployees, nameToGroup, rangeStart, rangeEnd, rangeDays, timingsById]);

  const detailItems = useMemo(() => {
    const rawQuery = detailChatQuery.trim().toLowerCase();
    const uuidQuery = parseUuidFromQuery(detailChatQuery);
    const list = detailItemsAll.filter((item) => {
      let statusMatches = true;
      const events = handoffsByChat.get(String(item.id)) || [];
      switch (detailStatus) {
        case 'all': statusMatches = true; break;
        case 'new': statusMatches = item.status === 'new'; break;
        case 'in_progress': statusMatches = item.status === 'unanswered' || item.status === 'answered'; break;
        case 'unanswered': statusMatches = item.status === 'unanswered'; break;
        case 'answered': statusMatches = item.status === 'answered'; break;
        case 'closed': statusMatches = item.status === 'closed'; break;
        case 'resumed': statusMatches = Boolean(item.hasResume); break;
        case 'handoff_return':
          statusMatches = events.some((h) => h.kind === 'return');
          break;
        case 'handoff_retake':
          statusMatches = events.some((h) => h.kind === 'retake' && !h.sameOperator);
          break;
        case 'handoff_retake_same':
          statusMatches = events.some((h) => h.kind === 'retake' && Boolean(h.sameOperator));
          break;
        case 'handoff_transfer':
          statusMatches = events.some((h) => h.kind === 'transfer');
          break;
        case 'handoff_transfer_in':
          statusMatches = events.some((h) => h.kind === 'transfer' && Boolean(h.to));
          break;
        default: statusMatches = true;
      }
      if (!statusMatches) return false;
      if (!rawQuery) return true;
      const uuid = String(item.uuid || '').toLowerCase();
      const id = String(item.id || '').toLowerCase();
      if (uuidQuery) return uuid.includes(uuidQuery);
      return uuid.includes(rawQuery) || id.includes(rawQuery);
    });
    return list.sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')));
  }, [detailItemsAll, detailStatus, detailChatQuery, handoffsByChat]);
  const detailItemsVisible = useMemo(
    () => detailItems.slice(0, detailVisibleLimit),
    [detailItems, detailVisibleLimit],
  );
  const showSolutionCol = detailStatus === 'closed' || detailStatus === 'resumed';

  const toggleMetric = (key) => {
    setMetrics((prev) => {
      if (prev.includes(key)) {
        if (prev.length === 1) return prev;
        return prev.filter((m) => m !== key);
      }
      return CHAT_METRIC_KEYS.filter((m) => prev.includes(m) || m === key);
    });
  };

  const handleGroupChange = (value) => {
    setGroup(value);
    if (value && selectedEmployees.length) {
      setSelectedEmployees((prev) => prev.filter((name) => {
        const empGroup = nameToGroup.get(name) || '';
        return !empGroup || empGroup === value;
      }));
    }
  };

  const toggleDetailExpand = (chatId) => {
    setExpandedDetailChats((prev) => {
      const next = new Set(prev);
      if (next.has(chatId)) next.delete(chatId);
      else next.add(chatId);
      return next;
    });
  };

  const openDetail = (statusKey) => {
    setDetailStatus(statusKey);
    setTimeout(() => {
      document.getElementById('chat-detail')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  };

  const openClosedForOperator = (operatorRow) => {
    setDetailStatus('closed');
    setSelectedEmployees([operatorRow.op]);
    const g = rowGroupOf(operatorRow);
    if (group && g !== group) setGroup('');
    setTimeout(() => {
      document.getElementById('chat-detail')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  };

  const resetCollectState = () => {
    setCollectMode('choose');
    setUploadFile(null);
    setUploadResult(null);
    setUploadError(null);
    setReportResult(null);
    setReportError(null);
  };

  const handleReportPeriodChange = (nextPeriod) => {
    setReportPeriod(nextPeriod);
    setReportResult(null);
    setReportError(null);
  };

  const handleReportAnchorChange = (value) => {
    if (!value) return;
    if (reportPeriod === 'year') {
      const candidate = `${value}-${reportEffectiveDay.slice(5)}`;
      if (anchorToDay('day', candidate)) {
        setReportSelectedDay(candidate);
        setReportResult(null);
        setReportError(null);
        return;
      }
    }
    const day = anchorToDay(reportPeriod, value);
    if (day) {
      setReportSelectedDay(day);
      setReportResult(null);
      setReportError(null);
    }
  };

  const openCollectModal = () => {
    resetCollectState();
    // По умолчанию отчёт открывается с тем же периодом/линией/группой,
    // что и страница (для произвольного диапазона — по ближайшему пресету);
    // в модальном окне их можно изменить независимо.
    let preset = { period: 'day', day: rangeEnd };
    if (isSingleDay) {
      preset = { period: 'day', day: rangeStart };
    } else {
      for (const kind of ['week', 'month']) {
        const anchorKey = anchorFromDay(kind, rangeStart);
        const candidate = rangeForAnchor(kind, anchorKey);
        if (candidate && candidate.start === rangeStart && candidate.end === rangeEnd) {
          preset = { period: kind, day: rangeStart };
          break;
        }
      }
    }
    setReportPeriod(preset.period);
    setReportSelectedDay(preset.day);
    setReportLineKey(activeChatLineKey || defaultLineKey);
    setReportGroup(group);
    setCollectOpen(true);
  };

  const closeCollectModal = () => {
    if (uploading || reportLoading) return;
    setCollectOpen(false);
  };

  const handleCollectFileChange = (event) => {
    const file = event.target.files?.[0] || null;
    setUploadFile(file);
    setUploadResult(null);
    setUploadError(null);
    event.target.value = '';
  };

  const submitCollectUpload = async () => {
    if (!uploadFile || uploading) return;
    setUploading(true);
    setUploadError(null);
    setUploadResult(null);
    try {
      const dataBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const raw = String(reader.result || '');
          resolve(raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw);
        };
        reader.onerror = () => reject(new Error('Не удалось прочитать файл'));
        reader.readAsDataURL(uploadFile);
      });
      const res = await fetch('/api/collect/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: uploadFile.name,
          dataBase64,
          lineKey: activeChatLineKey || defaultLineKey,
          lineName,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) throw new Error(json.error || json.message || `HTTP ${res.status}`);
      setUploadResult(json);
    } catch (err) {
      const raw = err?.message || String(err);
      setUploadError(/failed to fetch|networkerror|load failed/i.test(raw)
        ? 'Не удалось связаться с сервером. Проверьте, что запущен dev-сервер (npm run dev), и повторите загрузку.'
        : raw);
    } finally {
      setUploading(false);
    }
  };

  const triggerBlobDownload = (blob, filename) => {
    try {
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 15000);
    } catch {
      // если браузер заблокировал скачивание — доступна кнопка скачивания в окне
    }
  };

  const saveReportSabydoc = (report) => {
    if (!report?.sabydocBase64 || !report?.filename) return;
    try {
      const bin = atob(report.sabydocBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      triggerBlobDownload(
        new Blob([bytes], { type: 'application/octet-stream' }),
        report.filename,
      );
    } catch {
      // ignore
    }
  };

  const saveReportHtml = (report) => {
    if (!report?.html) return;
    const filename = report.htmlFilename || String(report.filename || 'report.html').replace(/\.sabydoc$/i, '.html');
    triggerBlobDownload(new Blob([report.html], { type: 'text/html;charset=utf-8' }), filename);
  };

  const copyReportLink = async (url) => {
    if (!url) return;
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
        copied = true;
      }
    } catch { /* попробуем fallback ниже */ }
    if (!copied) {
      try {
        const ta = document.createElement('textarea');
        ta.value = url;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand('copy');
        ta.remove();
      } catch { copied = false; }
    }
    setReportLinkCopied(copied ? 'copied' : 'manual');
    if (!copied) {
      try {
        const input = document.querySelector('.report-share-row input');
        if (input) { input.focus(); input.select(); }
      } catch { /* ignore */ }
    }
    if (reportLinkTimer.current) clearTimeout(reportLinkTimer.current);
    reportLinkTimer.current = setTimeout(() => setReportLinkCopied(null), copied ? 2200 : 5000);
  };

  const submitCollectReport = async () => {
    if (reportLoading) return;
    setReportLoading(true);
    setReportError(null);
    setReportResult(null);
    setReportLinkCopied(null);
    try {
      const res = await fetch('/api/collect/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reportType,
          lineKey: reportLineKey,
          period: reportPeriod,
          anchor: reportAnchor,
          rangeStart: reportRangeStart,
          rangeEnd: reportRangeEnd,
          rangeLabel: reportRangeLabel,
          group: reportGroup,
          selectedEmployees: [],
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setReportResult(json);
      saveReportSabydoc(json);
    } catch (err) {
      const raw = err?.message || String(err);
      setReportError(/failed to fetch|networkerror|load failed/i.test(raw)
        ? 'Не удалось связаться с сервером. Проверьте, что запущен dev-сервер (npm run dev), и повторите формирование отчёта.'
        : raw);
    } finally {
      setReportLoading(false);
    }
  };

  const handleDirectionChange = (nextRaw) => {
    const nextDirection = normalizeDirectionId(nextRaw);
    setDirectionKey(nextDirection);
    const nextLines = linesForDirection(nextDirection);
    if (!nextLines.some((line) => line.id === activeLineId)) {
      setLineKey(nextLines[0]?.id || activeLineId);
    }
  };

  const handleLineChange = (nextId) => {
    setLineKey(nextId);
  };

  const periodControls = (
    <div className="period-controls">
      <button
        type="button"
        className="period-file-btn"
        title="Сбор срезов: загрузить исторические данные (XML/XLS) или выгрузить отчёт за период"
        aria-label="Сбор срезов"
        onClick={openCollectModal}
      >
        <FileSpreadsheet size={17} />
      </button>
      <label className="select-wrap">
        <span className="select-label">Направление</span>
        <select
          className="select period-direction-select"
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
          className="select period-line-select"
          value={activeLineId}
          onChange={(e) => handleLineChange(e.target.value)}
          aria-label="Линия"
        >
          {availableLines.map((line) => (
            <option key={line.id} value={line.id}>{line.label}</option>
          ))}
        </select>
      </label>
      <PeriodRangePicker
        latestDay={latestDataDay}
        value={{ start: rangeStart, end: rangeEnd }}
        onChange={(next) => setChatRange(next)}
        statusOf={chatDayStatus}
        statusLabels={CHAT_STATUS_LABELS}
        legend={CHAT_CAL_LEGEND}
        dialogLabel="Выбор периода чатов"
      />
    </div>
  );

  const pageHeader = (
    <PageHeader
      title="Мониторинг чатов"
      actions={periodControls}
    />
  );

  if (!days.length || !latestSnap || !totals) {
    return (
      <div className="page">
        {pageHeader}
        <Card>
          <EmptyState
            title={
              !activeChatLineKey
                ? 'Чатовая линия не подключена'
                : days.length
                  ? 'Нет данных за выбранный период'
                  : 'Нет данных по чатам'
            }
            text={
              !activeChatLineKey
                ? `Для линии «${lineName}» мониторинг чатов не ведётся. Выберите линию 1л ЭДО, 2л ЭДО и БП или 2л ЭДО Ир (интеграционные решения) — по ним доступны срезы чатов.`
                : days.length
                  ? `За ${rangeLabel} срезов нет. Доступные дни в истории: ${days.join(', ')}. Измените период или дату.`
                  : 'Файл chats_stats.csv не найден или пуст, а фоновый сбор ещё не сохранил ни одного среза. Запустите dev-сервер или выполните npm run chats:sync.'
            }
          />
        </Card>
        <div className="page-note">
          <Users size={14} />
          Мониторинг ведётся по выбранной линии «{lineName}». Доступные линии:{' '}
          {availableLines.map((l) => l.label).join(', ')}. Исторические данные из chats_stats.csv
          (сентябрь) и живые срезы сохраняются в истории.
        </div>
      </div>
    );
  }

  const statCards = [
    {
      key: 'new',
      label: 'Новые (очередь)',
      value: totals.new || 0,
      icon: MessageSquare,
      sticker: true,
      help: 'Чаты, которые созданы впервые или возвращены в очередь и ещё не взяты в работу сотрудником',
      detailKey: 'new',
      compareKey: 'new',
    },
    {
      key: 'inProgress',
      label: 'В работе',
      value: totals.inProgress || 0,
      icon: Clock,
      sticker: true,
      help: 'Количество чатов, которые назначены на сотрудников',
      detailKey: 'in_progress',
      compareKey: 'inProgress',
    },
    {
      key: 'unanswered',
      label: 'Неотвеченные',
      value: totals.unanswered || 0,
      icon: AlertTriangle,
      sticker: true,
      hint: totals.overdue ? `просрочено: ${fmtNum(totals.overdue)}` : undefined,
      help: 'Количество чатов, в которых клиент ждёт нашего ответа',
      detailKey: 'unanswered',
      compareKey: 'unanswered',
    },
    {
      key: 'answered',
      label: 'Отвеченные',
      value: totals.answered || 0,
      icon: MessageCircle,
      sticker: true,
      help: 'Количество чатов, в которых мы дали ответ клиенту',
      detailKey: 'answered',
      compareKey: 'answered',
    },
    {
      key: 'completed',
      label: 'Завершено',
      value: completedForRange,
      icon: CheckCircle2,
      sticker: true,
      help: 'Количество закрытых чатов за выбранный период: для одного дня — итог дня, для нескольких дней — сумма завершённых по дням периода',
      detailKey: 'closed',
      compareKey: 'completed',
    },
    {
      key: 'resumed',
      label: 'Возобновлённые',
      value: resumedChatsCount,
      icon: RotateCcw,
      sticker: true,
      help: 'Количество чатов с повторными сессиями (возобновлениями) за выбранный период. Клик открывает детализацию чатов с фильтром «Возобновлено».',
      detailKey: 'resumed',
      compareKey: 'resumed',
    },
  ];

  const seriesTitle = (props) => {
    const point = props?.payload?.[0]?.payload;
    if (!point) return '';
    if (isSingleDay) return `${fmtDate(point.day)} · ${point.label}`;
    if (point.timeLabel) return `${fmtDayLabel(point.day)} · ${point.timeLabel}`;
    return fmtDayLabel(point.day);
  };

  const visibleStatCards = isClosedDay
    ? statCards.filter((card) => CLOSED_DAY_KPI_KEYS.includes(card.key))
    : statCards;
  // Для многодневного диапазона итоговые карточки «Завершено» и «Возобновлённые»
  // сравниваются с предыдущим периодом той же длины; остальные (текущее состояние
  // очереди/операторов) — с прошлым днём в это же время.
  const comparisonForCard = (compareKey) => (
    rangeDays > 1 && (compareKey === 'completed' || compareKey === 'resumed')
      ? prevPeriodComparison
      : prevDayComparison
  );
  const hasCompletedMetric = metrics.includes('completed');
  const lineMetrics = metrics.filter((m) => m !== 'completed');
  const trendAvailable = chartWindow.data.length >= 2 && lineMetrics.length > 0;
  const showCompletedCandles = hasCompletedMetric && isSingleDay;
  const showCompletedBars = hasCompletedMetric && !isSingleDay;
  const eventDaysLabel = eventTimelineDays.length === 1
    ? fmtDate(eventTimelineDays[0])
    : eventTimelineDays.map((d) => `${d.slice(8, 10)}.${d.slice(5, 7)}`).join(', ');
  const gapDaysLabel = gapTimelineDays.length === 1
    ? fmtDate(gapTimelineDays[0])
    : gapTimelineDays.map((d) => `${d.slice(8, 10)}.${d.slice(5, 7)}`).join(', ');
  const showWorkBaseline = hasCompletedMetric && !metrics.includes('inProgress');
  const dynamicsTooltip = (props) => {
    const payload = (props?.payload || []).filter((item) => {
      const key = String(item?.dataKey || '');
      return key !== 'completedCandleBase' && !key.startsWith('trend_');
    });
    return <ChartTooltip {...props} payload={payload} title={seriesTitle(props)} />;
  };

  return (
    <div className="page">
      {pageHeader}

      <div className={`stats-grid stats-grid-6 chat-kpi-grid ${isClosedDay ? 'is-closed-day' : ''}`}>
        {visibleStatCards.map(({ key, label, value, icon, hint, help, detailKey, compareKey, sticker }) => (
          <StatCard
            key={key}
            label={label}
            value={fmtNum(value)}
            icon={icon}
            sticker={sticker}
            color={CHAT_METRICS[key].color}
            hint={hint}
            help={help}
            footer={compareKey ? (
              <DayDiffFooter
                value={value}
                prevKey={compareKey}
                comparison={comparisonForCard(compareKey)}
              />
            ) : null}
            onClick={() => openDetail(detailKey)}
            active={detailStatus === detailKey}
          />
        ))}
      </div>

      <div className="grid grid-2-1">
        <Card>
          <CardHeader title="Динамика показателей" />
          <div className="scope-filters dynamics-filters">
            <ScopeSelects
              group={group}
              selectedEmployees={selectedEmployees}
              groups={groupOptions}
              employees={employeeOptions}
              onGroupChange={handleGroupChange}
              onEmployeesChange={setSelectedEmployees}
            />
            <button
              type="button"
              className={`dynamics-trend-btn ${trendEnabled ? 'is-active' : ''}`}
              onClick={() => setTrendEnabled((prev) => !prev)}
              disabled={!trendAvailable}
              aria-pressed={trendEnabled}
              title={
                trendAvailable
                  ? (trendEnabled
                    ? 'Скрыть линию тренда'
                    : 'Построить линию тренда по выбранным показателям')
                  : 'Линия тренда доступна, когда выбран линейный показатель и есть минимум две точки'
              }
              aria-label={trendEnabled
                ? 'Скрыть линию тренда на диаграмме'
                : 'Построить линию тренда на диаграмме'}
            >
              <TrendingUp size={15} />
            </button>
            <div className="dynamics-chip-row">
            <div className="dynamics-chip-metrics">
            {CHAT_METRIC_KEYS.map((key) => {
              const active = metrics.includes(key);
              const meta = CHAT_METRICS[key];
              return (
                <button
                  key={key}
                  type="button"
                  className={`metric-chip ${active ? 'is-active' : ''}`}
                  style={
                    active
                      ? { borderColor: `${meta.color}80`, background: `${meta.color}1f`, color: meta.color }
                      : undefined
                  }
                  onClick={() => toggleMetric(key)}
                >
                  <span className="metric-chip-dot" style={{ background: meta.color }} />
                  {meta.label}
                </button>
              );
            })}
            </div>
            <div className="dynamics-chip-controls">
              <div
                className="chart-zoom-controls"
                role="group"
                aria-label="Масштабирование диаграммы «Динамика показателей»"
              >
                <span
                  className="chart-zoom-scale"
                  title="Масштаб диаграммы. Колесо мыши с Ctrl — изменить масштаб, перетаскивание — сдвинуть видимую часть."
                >
                  {Math.round(chartZoom * 100)}%
                </span>
                <button
                  type="button"
                  className="chart-zoom-btn"
                  onClick={zoomChartOut}
                  disabled={!canZoomOut}
                  title="Уменьшить масштаб"
                  aria-label="Уменьшить масштаб диаграммы"
                >
                  <Minus size={13} />
                </button>
                <button
                  type="button"
                  className="chart-zoom-btn"
                  onClick={zoomChartIn}
                  disabled={!canZoomIn}
                  title="Увеличить масштаб"
                  aria-label="Увеличить масштаб диаграммы"
                >
                  <Plus size={13} />
                </button>
                <button
                  type="button"
                  className="chart-zoom-btn chart-zoom-reset"
                  onClick={resetChartZoom}
                  disabled={chartZoom <= 1}
                  title="Сбросить масштаб"
                  aria-label="Сбросить масштаб диаграммы"
                >
                  <RotateCcw size={12} />
                </button>
              </div>
              <div
                className={`chart-time-filter ${chartTimeFilterActive ? 'is-active' : ''}`}
                role="group"
                aria-label="Временной интервал детализации диаграммы"
              >
                <span
                  className="chart-time-filter-label"
                  title="Интервал времени (МСК): выберите начало и конец промежутка для детализации графика"
                >
                  <Clock size={13} strokeWidth={2} aria-hidden="true" />
                </span>
                <span className="chart-time-pair">
                  <span className="chart-time-cap">с</span>
                  <input
                    type="time"
                    className="chart-time-input"
                    value={chartTimeFrom}
                    onChange={(e) => setChartTimeFrom(e.target.value)}
                    aria-label="Начало временного интервала"
                    title="Начало интервала (время МСК)"
                  />
                </span>
                <span className="chart-time-arrow" aria-hidden="true">→</span>
                <span className="chart-time-pair">
                  <span className="chart-time-cap">по</span>
                  <input
                    type="time"
                    className="chart-time-input"
                    value={chartTimeTo}
                    onChange={(e) => setChartTimeTo(e.target.value)}
                    aria-label="Конец временного интервала"
                    title="Конец интервала (время МСК)"
                  />
                </span>
                {chartTimeFilterActive ? (
                  <button
                    type="button"
                    className="chart-time-clear"
                    onClick={() => { setChartTimeFrom(''); setChartTimeTo(''); }}
                    title="Сбросить временной интервал"
                    aria-label="Сбросить временной интервал"
                  >
                    <X size={12} />
                  </button>
                ) : null}
              </div>
            </div>
          </div>
          </div>
          <div
            ref={chartBoxRef}
            className={`chart-box dynamics-chart-box ${chartZoom > 1 && chartZoomAvailable ? 'is-zoomed' : ''} ${chartPanning ? 'is-panning' : ''}`}
            style={{ height: 350, touchAction: chartZoom > 1 ? 'none' : undefined }}
            onPointerDown={handleChartPointerDown}
            onPointerMove={handleChartPointerMove}
            onPointerUp={endChartPan}
            onPointerCancel={endChartPan}
            onDoubleClick={() => { if (chartZoom > 1) resetChartZoom(); }}
          >
            {chartZoom > 1 && chartZoomAvailable ? (
              <div className="chart-zoom-pan" role="group" aria-label="Сдвиг видимой части диаграммы">
                <span className="chart-zoom-range-label" title={chartWindow.data[0]?.fullLabel || ''}>
                  {chartWindow.data[0]?.fullLabel || chartWindow.data[0]?.label || ''}
                </span>
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.001"
                  value={chartPan}
                  onChange={(e) => setChartPan(Number(e.target.value))}
                  aria-label="Сдвиг видимой части диаграммы"
                  title="Сдвинуть видимую часть диаграммы"
                />
                <span className="chart-zoom-range-label" title={chartWindow.data[chartWindow.data.length - 1]?.fullLabel || ''}>
                  {chartWindow.data[chartWindow.data.length - 1]?.fullLabel || chartWindow.data[chartWindow.data.length - 1]?.label || ''}
                </span>
              </div>
            ) : null}
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart
                accessibilityLayer={false}
                data={trendData.rows}
                margin={{ top: chartZoom > 1 && chartZoomAvailable ? 30 : 12, right: showCompletedBars ? 2 : 16, bottom: 0, left: -14 }}
              >
                <CartesianGrid vertical={false} stroke="rgba(148,163,184,0.12)" />
                <XAxis
                  dataKey="label"
                  tick={{ fill: '#8b98b8', fontSize: 12 }}
                  axisLine={false}
                  tickLine={false}
                  minTickGap={isSingleDay ? 44 : 68}
                />
                <YAxis
                  yAxisId="left"
                  allowDecimals
                  tick={{ fill: '#8b98b8', fontSize: 12 }}
                  axisLine={false}
                  tickLine={false}
                />
                {showCompletedBars ? (
                  <YAxis
                    yAxisId="right"
                    orientation="right"
                    allowDecimals
                    tick={{ fill: '#8b98b8', fontSize: 12 }}
                    axisLine={false}
                    tickLine={false}
                    width={40}
                  />
                ) : null}
                <Tooltip content={dynamicsTooltip} />
                {lineMetrics.map((m) => (
                  <Line
                    key={m}
                    yAxisId="left"
                    type="basis"
                    dataKey={m}
                    name={CHAT_METRICS[m].label}
                    stroke={CHAT_METRICS[m].color}
                    strokeWidth={2.2}
                    dot={!isSingleDay && chartFilteredData.length <= 60 ? { r: 2.5, strokeWidth: 0, fill: CHAT_METRICS[m].color } : false}
                    activeDot={{ r: 4, strokeWidth: 0, fill: CHAT_METRICS[m].color }}
                    isAnimationActive={false}
                  />
                ))}
                {trendEnabled && trendData.metrics.map((m) => (
                  <Line
                    key={`trend-${m}`}
                    yAxisId="left"
                    type="linear"
                    dataKey={`trend_${m}`}
                    name={`${CHAT_METRICS[m].label} · тренд`}
                    stroke={CHAT_METRICS[m].color}
                    strokeWidth={1.6}
                    strokeDasharray="6 4"
                    strokeOpacity={0.78}
                    dot={false}
                    activeDot={false}
                    isAnimationActive={false}
                  />
                ))}
                {showWorkBaseline ? (
                  <Line
                    yAxisId="left"
                    type="basis"
                    dataKey="inProgress"
                    name="В работе (база для завершённых)"
                    stroke={CHAT_METRICS.inProgress.color}
                    strokeWidth={1.4}
                    strokeDasharray="4 4"
                    strokeOpacity={0.65}
                    dot={false}
                    activeDot={{ r: 3, strokeWidth: 0, fill: CHAT_METRICS.inProgress.color }}
                    isAnimationActive={false}
                  />
                ) : null}
                {showCompletedCandles ? (
                  <>
                    <Bar
                      yAxisId="left"
                      dataKey="completedCandleBase"
                      stackId="completedCandle"
                      fill="transparent"
                      stroke="none"
                      barSize={8}
                      isAnimationActive={false}
                    />
                    <Bar
                      yAxisId="left"
                      dataKey="completedCandle"
                      stackId="completedCandle"
                      name="Завершённые (закрыто за интервал)"
                      fill={CHAT_METRICS.completed.color}
                      barSize={8}
                      shape={<CompletedCandleShape />}
                      isAnimationActive={false}
                    />
                  </>
                ) : null}
                {showCompletedBars ? (
                  <Bar
                    yAxisId="right"
                    dataKey="completedDelta"
                    name="Завершённые (закрыто за интервал)"
                    fill={CHAT_METRICS.completed.color}
                    fillOpacity={0.62}
                    radius={[3, 3, 0, 0]}
                    maxBarSize={22}
                    isAnimationActive={false}
                  />
                ) : null}
              </ComposedChart>
            </ResponsiveContainer>
          </div>
          {employeeLegend.length ? (
            <div className="chart-employee-legend" title="Сотрудники, вошедшие в расчёт диаграммы за выбранный период">
              <span className="chart-employee-legend-label">Сотрудники:</span>
              {employeeLegend.map((p) => (
                <span key={p.full} className="chart-employee-legend-item" title={p.full}>
                  {p.short}
                </span>
              ))}
            </div>
          ) : null}
        </Card>

        <Card className="top-operators-card">
          <CardHeader
            title={topMode === 'workload' ? 'Загруженность операторов' : 'Топ операторов'}
            actions={
              <div className="segmented">
                <button
                  type="button"
                  className={topMode === 'completed' ? 'is-active' : ''}
                  onClick={() => setTopMode('completed')}
                >
                  Завершено
                </button>
                <button
                  type="button"
                  className={topMode === 'workload' ? 'is-active' : ''}
                  onClick={() => setTopMode('workload')}
                >
                  Ср. в работе
                </button>
              </div>
            }
          />
          <div className="scope-filters">
            <ScopeSelects
              group={group}
              selectedEmployees={selectedEmployees}
              groups={groupOptions}
              employees={employeeOptions}
              onGroupChange={handleGroupChange}
              onEmployeesChange={setSelectedEmployees}
            />
          </div>
          {topOperators.length === 0 || topOperators.every((o) => !o.value) ? (
            <EmptyState
              title={latestRows.length === 0 ? 'Нет операторов в выборке' : 'Нет данных'}
              text={
                latestRows.length === 0
                  ? 'Нет сотрудников по выбранным фильтрам или все они вне смены.'
                  : topMode === 'workload'
                    ? 'Живые срезы за этот период ещё не накоплены — нет фоновых данных для расчёта среднего числа чатов «В работе».'
                    : 'За выбранный период нет завершённых чатов у операторов.'
              }
            />
          ) : (
            <div className="chart-box top-operators-chart">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={topOperators}
                  layout="vertical"
                  margin={{ top: 4, right: 22, bottom: 0, left: 4 }}
                  barCategoryGap="24%"
                >
                  <CartesianGrid horizontal={false} stroke="rgba(148,163,184,0.12)" />
                  <XAxis
                    type="number"
                    allowDecimals={topMode === 'workload'}
                    tick={{ fill: '#8b98b8', fontSize: 12 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    type="category"
                    dataKey="name"
                    width={150}
                    tick={{ fill: '#c7d0e6', fontSize: 11.5 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: 'rgba(124,140,255,0.07)' }}
                    content={
                      <ChartTooltip
                        valueFormatter={(v) =>
                          topMode === 'workload'
                            ? new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(Number(v) || 0)
                            : fmtNum(v)
                        }
                      />
                    }
                  />
                  <Bar
                    isAnimationActive={false}
                    dataKey="value"
                    name={topMode === 'workload' ? 'Ср. в работе' : 'Завершено'}
                    fill={topMode === 'workload' ? '#60a5fa' : '#a78bfa'}
                    radius={[0, 5, 5, 0]}
                    maxBarSize={18}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </Card>
      </div>

      <Card className="table-card closed-registry-card" id="chat-detail">
        <CardHeader
          title="Детализация чатов"
        />
        <div className="scope-filters detail-filters">
          <div className="select-wrap select-wrap-compact">
            <FilterSelect
              value={detailStatus}
              options={DETAIL_STATUSES.map((s) => ({ value: s.key, label: s.label }))}
              onChange={setDetailStatus}
              ariaLabel="Статус"
              searchPlaceholder="Поиск по статусу…"
            />
          </div>
          <ScopeSelects
            group={group}
            selectedEmployees={selectedEmployees}
            groups={groupOptions}
            employees={employeeOptions}
            onGroupChange={handleGroupChange}
            onEmployeesChange={setSelectedEmployees}
          />
          <div className="time-detail-search-wrap detail-chat-search-wrap">
            <div className="search-box time-detail-search detail-chat-search">
              <Link2 size={15} />
              <input
                type="search"
                value={detailChatQuery}
                onChange={(e) => setDetailChatQuery(e.target.value)}
                placeholder="Ссылка на чат:"
                title="Вставьте ссылку на чат вида https://online.saby.ru/consultations/<uuid> (или UUID / ID чата)"
                aria-label="Поиск по ссылке на чат"
                spellCheck={false}
                autoComplete="off"
              />
              {detailChatQuery ? (
                <button
                  type="button"
                  className="time-detail-search-clear"
                  onClick={() => setDetailChatQuery('')}
                  title="Очистить поиск"
                  aria-label="Очистить поиск по ссылке"
                >
                  <X size={13} />
                </button>
              ) : null}
            </div>
          </div>
        </div>
        {detailItems.length === 0 ? (
          <EmptyState
            title={
              detailItemsAll.length
                ? 'Чатов по выбранным фильтрам нет'
                : detailStatus === 'closed'
                  ? 'Завершённых чатов за выбранный период нет'
                  : detailStatus === 'resumed'
                    ? 'Возобновлённых чатов за выбранный период нет'
                    : 'Нет детализированных чатов за выбранный период'
            }
            text={
              detailItemsAll.length
                ? 'Измените статус, группу, сотрудника или ссылку на чат. Детализация строится по срезам и событиям чатов за выбранный период (для многодневного периода — по всем дням).'
                : 'Детализация (ID чата, клиент, канал, статус, время) доступна по живым срезам и событиям чатов. В историческом CSV за сентябрь есть только агрегаты; для него список чатов не сохраняется.'
            }
          />
        ) : (
          <>
            <div className="table-wrap table-scroll table-scroll-detail">
              <table className="data-table closed-table">
                <thead>
                  <tr>
                    <th>Дата</th>
                    <th className="num">Время</th>
                    <th>Статус</th>
                    <th>Чат</th>
                    <th>Клиент</th>
                    <th>Компания</th>
                    <th>Канал</th>
                    <th>Оператор</th>
                    {showSolutionCol ? <th className="num">Время решения</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {detailItemsVisible.map((item) => {
                    const st = BASE_STATUS_META[item.status] || { label: item.status || '—', tone: 'neutral' };
                    const handoffBadges = handoffBadgesForChat(handoffsByChat.get(String(item.id)) || []);
                    const timingList = timingsById.get(String(item.id)) || [];
                    const timing = item.hasResume
                      ? (item.primaryTimingKey
                        ? (item.sessionTimings || []).find((t) => t.key === item.primaryTimingKey) || item.sessionTimings?.[0]
                        : item.sessionTimings?.[0])
                      : findTimingForDetail(item, timingList);
                    const isResumed = Boolean(item.hasResume);
                    const chatKey = String(item.id);
                    const expanded = Boolean(item.hasResume && expandedDetailChats.has(chatKey));
                    const colSpan = showSolutionCol ? 9 : 8;
                    const detailChatUrl = item.uuid ? `https://online.saby.ru/consultations/${item.uuid}` : '';
                    const detailDay = String(item.day || item.time || '').slice(0, 10) || timing?.day || '';
                    const detailStatusCount = 1 + handoffBadges.length + (isResumed ? 1 : 0)
                      + (Number(timing?.autoReplyCount) > 0 ? 1 : 0);
                    const isLastOpened = isSameChatTarget({ uuid: item.uuid, url: detailChatUrl, chatId: item.id }, lastOpenedChat);
                    return (
                      <Fragment key={`${item.status}-${item.id}-${item.time || ''}`}>
                        <tr className={[item.hasResume ? 'detail-resumed-row' : '', isLastOpened ? 'is-last-opened-row' : ''].filter(Boolean).join(' ')}>
                          <td className="nowrap">{fmtDateShort(detailDay)}</td>
                          <td className="num nowrap">
                            <div className="detail-time-cell">
                              {item.hasResume ? (
                                <button
                                  type="button"
                                  className="detail-expand-btn"
                                  onClick={() => toggleDetailExpand(chatKey)}
                                  aria-expanded={expanded}
                                  title={expanded ? 'Свернуть сессии консультации' : 'Показать все сессии консультации'}
                                >
                                  {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                </button>
                              ) : (
                                <span className="detail-expand-spacer" />
                              )}
                              <span>{fmtStamp(item.time) || '—'}</span>
                            </div>
                          </td>
                          <td>
                            <div className={`detail-status-cell${detailStatusCount >= 4 ? ' is-two-col' : ''}`}>
                              <Badge tone={st.tone} dot>{st.label}</Badge>
                              {handoffBadges.map((badge) => (
                                <span key={badge.key} title={badge.title}>
                                  <Badge tone={badge.tone} dot>{badge.label}</Badge>
                                </span>
                              ))}
                              {isResumed ? (
                                <Badge tone="orange" dot>
                                  <span title={item.hasResume ? `Сессий консультации: ${item.sessionCount || 1}` : undefined}>
                                    Возобновлён
                                  </span>
                                </Badge>
                              ) : null}
                              {Number(timing?.autoReplyCount) > 0 ? <AutoReplyBadge timing={timing} /> : null}
                            </div>
                          </td>
                          <td>
                            {item.uuid ? (
                              <ChatOpenLink
                                className="chat-id-chip chat-id-link"
                                href={detailChatUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                mark="compact"
                                title={`Открыть чат #${item.id} в Saby`}
                              >
                                #{item.id}
                              </ChatOpenLink>
                            ) : (
                              <span className="chat-id-chip" title={`Чат #${item.id}`}>#{item.id}</span>
                            )}
                          </td>
                          <td>
                            <div className="registry-client-cell">
                              <span>{item.client || '—'}</span>
                            </div>
                          </td>
                          <td>
                            {item.counterparty && item.counterparty !== item.client
                              ? <span className="registry-company">{item.counterparty}</span>
                              : <span className="muted">—</span>}
                          </td>
                          <td>{item.channel || <span className="muted">—</span>}</td>
                          <td>
                            {item.operatorName ? (
                              <div className="handoff-person">
                                <span>{item.operatorName}</span>
                                {item.operatorGroup ? <span className="handoff-dept">{item.operatorGroup}</span> : null}
                              </div>
                            ) : (
                              <span className="muted">Очередь</span>
                            )}
                          </td>
                          {showSolutionCol ? (
                            <td className="num nowrap" title={
                              timing
                                ? `Реакция: ${fmtDuration(timing.reactionSec)} · Ср. итерация: ${fmtIteration(timing)}${timing.noReply ? ' · Оператор не ответил клиенту' : ''}`
                                : undefined
                            }>
                              <SolutionDisplay timing={timing} />
                            </td>
                          ) : null}
                        </tr>
                        {expanded ? (
                          <tr className="detail-sessions-row">
                            <td colSpan={colSpan}>
                              <div className="detail-sessions-block">
                                <div className="detail-sessions-head">
                                  Сессии консультации #{item.id}: {item.sessionCount || item.sessionTimings.length} сессий
                                  {item.sessionTimings.length > (item.sessionCount || 1)
                                    ? `, ${item.sessionTimings.length} операторских сегментов`
                                    : ''}
                                </div>
                                <div className="detail-sessions-scroll">
                                  <table className="detail-sessions-table">
                                    <thead>
                                      <tr>
                                        <th>Сессия</th>
                                        <th>Период</th>
                                        <th>Оператор</th>
                                        <th>Статус</th>
                                        <th className="num">Реакция</th>
                                        <th className="num">Ср. итерация</th>
                                        <th className="num">Решение</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {item.sessionTimings.map((t) => {
                                        const sSt = BASE_STATUS_META[t.status] || { label: t.status || '—', tone: 'neutral' };
                                        const sHandoffBadges = handoffBadgesForTiming(t, handoffsByChat.get(String(item.id)) || []);
                                        const isTransferred = t.status === 'transferred';
                                        const sBaseHidden = isTransferred && sHandoffBadges.some((badge) => (
                                          badge.label === 'Возврат в очередь' || badge.label === 'Передача'
                                        ));
                                        const opSegment = Number(t.operatorSegment) || 1;
                                        const opSegmentsTotal = Number(t.operatorSegmentsTotal) || 1;
                                        const startRaw = opSegment === 1
                                          ? (t.sessionStartRaw || t.takenAt || '')
                                          : (t.takenAt || t.segmentEndRaw || '');
                                        const endRaw = t.segmentEndRaw || t.closedAt || t.lastMessageAt || '';
                                        const sStatusCount = (sBaseHidden ? 0 : 1) + sHandoffBadges.length + (t.noReply ? 1 : 0)
                                          + (Number(t.autoReplyCount) > 0 ? 1 : 0);
                                        return (
                                          <tr
                                            key={t.key || `${t.id}:${t.session || 1}:${opSegment}`}
                                            className={t.noReply ? 'is-no-reply-row' : undefined}
                                          >
                                            <td className="nowrap">
                                              Сессия {t.session || 1}
                                              {opSegmentsTotal > 1 ? ` · опер. ${opSegment}/${opSegmentsTotal}` : ''}
                                            </td>
                                            <td className="nowrap">
                                              {fmtStamp(startRaw) || '—'}{endRaw ? `–${fmtStamp(endRaw) || '—'}` : ''}
                                            </td>
                                            <td>
                                              {t.operatorName ? (
                                                <div className="handoff-person">
                                                  <span>{t.operatorName}</span>
                                                  {t.operatorDept ? <span className="handoff-dept">{t.operatorDept}</span> : null}
                                                </div>
                                              ) : t.operatorUnknown ? (
                                                <span
                                                  className="muted"
                                                  title="Saby скрыл имя оператора в сгруппированном служебном сообщении"
                                                >
                                                  Не определён
                                                </span>
                                              ) : (
                                                <span className="muted">—</span>
                                              )}
                                            </td>
                                            <td>
                                              <div className={`detail-status-cell${sStatusCount >= 4 ? ' is-two-col' : ''}`}>
                                                {!sBaseHidden ? <Badge tone={sSt.tone} dot>{sSt.label}</Badge> : null}
                                                {sHandoffBadges.map((badge) => (
                                                  <span key={badge.key} title={badge.title}>
                                                    <Badge tone={badge.tone} dot>{badge.label}</Badge>
                                                  </span>
                                                ))}
                                                {t.noReply ? <Badge tone="red" dot>Не ответил</Badge> : null}
                                                <AutoReplyBadge timing={t} />
                                              </div>
                                            </td>
                                            <td className="num nowrap">{fmtDuration(t.reactionSec)}</td>
                                            <td className="num nowrap">{fmtIteration(t)}</td>
                                            <td
                                              className="num nowrap"
                                              title={timingSolutionTitle(t)}
                                            >
                                              <SolutionDisplay timing={t} />
                                            </td>
                                          </tr>
                                        );
                                      })}
                                    </tbody>
                                  </table>
                                </div>
                              </div>
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {detailItems.length > detailItemsVisible.length ? (
              <div className="load-more-row">
                <span className="pagination-info">
                  Показано {fmtNum(detailItemsVisible.length)} из {fmtNum(detailItems.length)}
                </span>
                <button
                  type="button"
                  className="btn-ghost btn-inline"
                  onClick={() => setDetailVisibleLimit((n) => n + DETAIL_VISIBLE_STEP)}
                >
                  Показать ещё {fmtNum(Math.min(DETAIL_VISIBLE_STEP, detailItems.length - detailItemsVisible.length))}
                </button>
              </div>
            ) : null}
          </>
        )}
      </Card>

      <Card className="table-card">
        <CardHeader
          title="Операторы онлайн"
        />
        <div className="scope-filters">
          <ScopeSelects
            group={group}
            selectedEmployees={selectedEmployees}
            groups={groupOptions}
            employees={employeeOptions}
            onGroupChange={handleGroupChange}
            onEmployeesChange={setSelectedEmployees}
          />
        </div>

        {operatorRows.length === 0 ? (
          <EmptyState
            title="Нет операторов в выборке"
            text={'Сотрудники линии «' + lineName + '» сейчас вне рабочей смены или не подходят под выбранные группу/сотрудника.'}
          />
        ) : (
          <div
            ref={operatorsScrollRef}
            className="table-wrap table-scroll table-scroll-operators"
            style={operatorsListMaxHeight ? { maxHeight: operatorsListMaxHeight } : undefined}
          >
            <table className="data-table operators-table">
              <thead>
                <tr>
                  <th>Оператор</th>
                  <th>Чаты в работе</th>
                  <th className="num">Новые</th>
                  <th className="num">Неотвеченные</th>
                  <th className="num">Отвеченные</th>
                  <th className="num">В работе</th>
                  <th className="num">Завершённые</th>
                  <th className="num">Ср. / пик в работе</th>
                  <th>Переливы за день</th>
                </tr>
              </thead>
              <tbody>
                {operatorRows.map((o) => {
                  const st = o.stat;
                  const chats = Array.isArray(o.chats) ? o.chats : (st.lastChats || []);
                  const shownChats = chats.slice(0, 4);
                  const chatUuids = new Map();
                  for (const chat of o.chatDetails || []) {
                    if (chat?.id != null && chat.uuid) chatUuids.set(String(chat.id), String(chat.uuid));
                  }
                  for (const chat of o.closedChats || []) {
                    if (chat?.id != null && chat.uuid && !chatUuids.has(String(chat.id))) {
                      chatUuids.set(String(chat.id), String(chat.uuid));
                    }
                  }
                  const uuidForChat = (id) => {
                    const key = String(id);
                    if (chatUuids.has(key)) return chatUuids.get(key);
                    const timing = (timingsById.get(key) || []).find((t) => t.uuid);
                    return timing?.uuid || null;
                  };
                  const flow = [];
                  if (st.returns) flow.push({ text: `возвраты ${st.returns}`, cls: 'is-amber' });
                  if (st.transfersOut) flow.push({ text: `передал ${st.transfersOut}`, cls: 'is-violet' });
                  if (st.transfersIn) flow.push({ text: `принял ${st.transfersIn}`, cls: 'is-violet' });
                  if (st.retakes) flow.push({ text: `из очереди ${st.retakes}`, cls: 'is-blue' });
                  if (st.resumes) flow.push({ text: `возобновлено ${st.resumes}`, cls: 'is-orange' });
                  const hasLive = st.polls > 0;
                  const hasClosedDetails = (o.closedChats?.length || 0) > 0;
                  const deptLabel = o.dept || (o.groupName && o.groupName !== 'Без группы' ? o.groupName : '');
                  return (
                    <tr key={o.uuid || o.op}>
                      <td>
                        <div className="person-cell">
                          <span className="avatar avatar-sm">{initials(o.op)}</span>
                          <div className="operator-cell-text">
                            <span className="person-name">{o.op}</span>
                            {deptLabel ? <span className="operator-dept">{deptLabel}</span> : null}
                          </div>
                        </div>
                      </td>
                      <td>
                        {shownChats.length ? (
                          <div className="chat-id-list">
                            {shownChats.map((id) => {
                              const uuid = uuidForChat(id);
                              return uuid ? (
                                <ChatOpenLink
                                  key={id}
                                  className="chat-id-chip chat-id-link"
                                  href={`https://online.saby.ru/consultations/${uuid}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  title={`Открыть чат #${id} в Saby`}
                                >
                                  #{id}
                                </ChatOpenLink>
                              ) : (
                                <span key={id} className="chat-id-chip" title={`ID чата ${id}`}>#{id}</span>
                              );
                            })}
                            {chats.length > shownChats.length ? (
                              <span className="chat-id-more" title={chats.slice(shownChats.length).map((id) => `#${id}`).join(', ')}>
                                +{chats.length - shownChats.length}
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="num">{fmtNum(o.n)}</td>
                      <td className="num">
                        <span className={o.overdue > 0 ? 'text-danger' : ''}>{fmtNum(o.u)}</span>
                        {o.overdue > 0 ? (
                          <span className="overdue-note">{o.overdue} просроч.</span>
                        ) : null}
                      </td>
                      <td className="num">{fmtNum(o.a)}</td>
                      <td className="num">{fmtNum(o.w)}</td>
                      <td className="num">
                        {hasClosedDetails ? (
                          <button
                            type="button"
                            className="closed-count-btn"
                            title={`Открыть детализацию завершённых чатов: ${o.op}`}
                            onClick={() => openClosedForOperator(o)}
                          >
                            <b>{fmtNum(o.c)}</b>
                          </button>
                        ) : (
                          <b>{fmtNum(o.c)}</b>
                        )}
                      </td>
                      <td className="num nowrap">
                        {hasLive ? (
                          <>
                            {st.avgWork.toFixed(1)}
                            <span className="muted"> / {fmtNum(st.maxWork)}</span>
                          </>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td>
                        {flow.length ? (
                          <div className="flow-tags">
                            {flow.map((f) => (
                              <span key={f.text} className={`flow-tag ${f.cls}`}>{f.text}</span>
                            ))}
                          </div>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="stats-grid stats-grid-3">
        <StatCard
          label="Время реакции"
          value={fmtDuration(timeMetrics.reaction.avg)}
          icon={Clock}
          sticker
          color="#60a5fa"
          hint={timeHint(timeMetrics.reaction)}
          footer={timeMetrics.reaction.count ? (
            <div className="timing-goal">
              <div className="timing-goal-head">
                <span>Цель ≤ {TIMING_TARGET_LABELS.reaction}</span>
                <b>{timeMetrics.reaction.pct}%</b>
              </div>
              <ProgressBar value={timeMetrics.reaction.pct || 0} color="#60a5fa" height={5} />
              <div className="timing-goal-sub">
                достигнуто: {fmtNum(timeMetrics.reaction.met)} из {fmtNum(timeMetrics.reaction.count)}
              </div>
            </div>
          ) : undefined}
          help={`Время от поступления чата в «Новые» до взятия в работу сотрудником. Для линий 2-й ступени (2л ЭДО и БП, 2л ЭДО Ир) отсчёт идёт от момента поступления чата в линию после передачи с 1-й линии. Цель — не более ${TIMING_TARGET_LABELS.reaction}; процент — доля чатов, уложившихся в цель.`}
        />
        <StatCard
          label="Время итерации"
          value={fmtDuration(timeMetrics.iteration.avg)}
          valueExtra={`ср. итераций: ${fmtAvgDecimal(timeMetrics.iterationCount.avg) || '—'}`}
          valueExtraTitle={
            timeMetrics.iterationCount.count
              ? `Среднее количество итераций на сессию за период: ${fmtAvgDecimal(timeMetrics.iterationCount.avg)} (сессий с данными: ${fmtNum(timeMetrics.iterationCount.count)})`
              : 'Нет данных о количестве итераций за период'
          }
          icon={RotateCcw}
          sticker
          color="#fbbf24"
          hint={timeHint(timeMetrics.iteration)}
          footer={timeMetrics.iteration.count ? (
            <div className="timing-goal">
              <div className="timing-goal-head">
                <span>Цель ≤ {TIMING_TARGET_LABELS.iteration}</span>
                <b>{timeMetrics.iteration.pct}%</b>
              </div>
              <ProgressBar value={timeMetrics.iteration.pct || 0} color="#fbbf24" height={5} />
              <div className="timing-goal-sub">
                достигнуто: {fmtNum(timeMetrics.iteration.met)} из {fmtNum(timeMetrics.iteration.count)}
              </div>
            </div>
          ) : undefined}
          help={`Среднее время одной итерации по сессии консультации сотрудника (в скобках — число итераций в сессии). Первая итерация считается от взятия чата в работу до первого ответа оператора (ожидание в очереди относится к времени реакции, а не к итерации), последующие — от первого неотвеченного сообщения клиента до ответа оператора; несколько сообщений клиента подряд или несколько ответов оператора подряд образуют одну итерацию. Для сессий без сохранённого таймлайна сообщений используется резервный расчёт по полю «ВремяОтвета» Saby / переходам статуса. Цель — не более ${TIMING_TARGET_LABELS.iteration}; процент — доля чатов/сессий в пределах цели. Справа от среднего времени более тусклым оттенком — среднее количество итераций на сессию за период.`}
        />
        <StatCard
          label="Время решения"
          value={fmtDuration(timeMetrics.solution.avg)}
          valueExtra={`ср. ответ клиента: ${fmtDuration(timeMetrics.clientResponse.avg)}`}
          valueExtraTitle={
            timeMetrics.clientResponse.avg != null
              ? `Среднее время ответа клиента после сообщения оператора: ${fmtDuration(timeMetrics.clientResponse.avg)} (замеров: ${fmtNum(timeMetrics.clientResponse.count)})`
              : 'Нет данных о времени ответа клиента за период'
          }
          icon={CheckCircle2}
          sticker
          color="#34d399"
          hint={timeHint(timeMetrics.solution)}
          footer={timeMetrics.solution.count ? (
            <div className="timing-goal">
              <div className="timing-goal-head">
                <span>Цель ≤ {TIMING_TARGET_LABELS.solution}</span>
                <b>{timeMetrics.solution.pct}%</b>
              </div>
              <ProgressBar value={timeMetrics.solution.pct || 0} color="#34d399" height={5} />
              <div className="timing-goal-sub">
                достигнуто: {fmtNum(timeMetrics.solution.met)} из {fmtNum(timeMetrics.solution.count)}
              </div>
            </div>
          ) : undefined}
          help={`Время от взятия чата в работу до завершения (для 1-й линии — по последнему сообщению/закрытию). Для линий 2-й ступени решение считается от поступления чата в линию после передачи с 1-й линии до последнего ответа/закрытия. Цель — не более ${TIMING_TARGET_LABELS.solution}; процент — доля чатов в пределах цели. Справа от среднего времени более тусклым оттенком — среднее время ответа клиента после сообщения оператора (по фактическим ответам клиента в чатах).`}
        />
      </div>

      <Card className="table-card">
        <CardHeader
          title="Детализация по времени"
        />
        <div className="scope-filters detail-filters time-detail-filters">
          <div className="select-wrap select-wrap-compact">
            <FilterSelect
              value={timeFilters.reaction}
              options={TIME_YES_NO_REACTION}
              onChange={(next) => setTimeFilters((prev) => ({ ...prev, reaction: next }))}
              ariaLabel="Реакция до 1 минуты"
            />
          </div>
          <div className="select-wrap select-wrap-compact">
            <FilterSelect
              value={timeFilters.iteration}
              options={TIME_YES_NO_ITERATION}
              onChange={(next) => setTimeFilters((prev) => ({ ...prev, iteration: next }))}
              ariaLabel="Итерация до 5 минут"
            />
          </div>
          <div className="select-wrap select-wrap-compact">
            <FilterSelect
              value={timeFilters.solution}
              options={TIME_YES_NO_SOLUTION}
              onChange={(next) => setTimeFilters((prev) => ({ ...prev, solution: next }))}
              ariaLabel="Решение до 20 минут"
            />
          </div>
          <div className="select-wrap select-wrap-compact">
            <FilterSelect
              value={timeStatusFilter}
              options={TIME_STATUS_OPTIONS}
              onChange={setTimeStatusFilter}
              ariaLabel="Статус"
              searchPlaceholder="Поиск по статусу…"
            />
          </div>
          <div className="select-wrap select-wrap-compact">
            <EmployeeMultiSelect
              values={timeEmployeeFilter}
              options={timeEmployeeOptions}
              onChange={setTimeEmployeeFilter}
            />
          </div>
          <div className="time-detail-search-wrap detail-chat-search-wrap">
            <div className="search-box time-detail-search detail-chat-search">
              <Link2 size={15} />
              <input
                type="search"
                value={timeChatQuery}
                onChange={(e) => setTimeChatQuery(e.target.value)}
                placeholder="Ссылка на чат:"
                title="Вставьте ссылку на чат вида https://online.saby.ru/consultations/<uuid> (или UUID / ID чата)"
                aria-label="Поиск по ссылке на чат"
                spellCheck={false}
                autoComplete="off"
              />
              {timeChatQuery ? (
                <button
                  type="button"
                  className="time-detail-search-clear"
                  onClick={() => setTimeChatQuery('')}
                  title="Очистить поиск"
                  aria-label="Очистить поиск по ссылке"
                >
                  <X size={13} />
                </button>
              ) : null}
            </div>
          </div>
        </div>
        {timeFiltered.length === 0 ? (
          <EmptyState
            title="Нет чатов по выбранным условиям"
            text={
              scopedTimings.length
                ? 'Измените значения фильтров времени, сотрудника или поиск по ссылке на чат (также проверьте период и группу).'
                : 'За выбранный период нет рассчитанных таймингов чатов.'
            }
          />
        ) : (
          <>
            <div className="table-wrap table-scroll">
              <table className="data-table closed-table time-detail-table">
                <colgroup>
                  <col className="tdc-date" />
                  <col className="tdc-time" />
                  <col className="tdc-chat" />
                  <col className="tdc-client" />
                  <col className="tdc-operator" />
                  <col className="tdc-status" />
                  <col className="tdc-client-resp" />
                  <col className="tdc-reaction" />
                  <col className="tdc-iteration" />
                  <col className="tdc-solution" />
                  <col className="tdc-spacer" />
                </colgroup>
                <thead>
                  <tr>
                    <th>Дата</th>
                    <th>Время</th>
                    <th>Чат</th>
                    <th>Клиент</th>
                    <th>Оператор</th>
                    <th>Статус</th>
                    {renderTimeSortHeader('clientResponse', 'Ответ клиента', 'Среднее время ответа клиента в чате после сообщения оператора')}
                    {renderTimeSortHeader('reaction', 'Реакция')}
                    {renderTimeSortHeader('iteration', 'Ср. итерация')}
                    {renderTimeSortHeader('solution', 'Решение')}
                    <th className="time-detail-spacer" aria-hidden="true" />
                  </tr>
                </thead>
                <tbody>
                  {timeFilteredVisible.map((t) => {
                    const st = BASE_STATUS_META[t.status] || { label: t.status || '—', tone: 'neutral' };
                    const timeHandoffBadges = handoffBadgesForTiming(t, handoffsByChat.get(String(t.id)) || []);
                    const timeBaseHidden = t.status === 'transferred' && timeHandoffBadges.some((badge) => (
                      badge.label === 'Возврат в очередь' || badge.label === 'Передача'
                    ));
                    const timeStatusCount = (timeBaseHidden ? 0 : 1) + timeHandoffBadges.length
                      + (t.resumed ? 1 : 0) + (t.noReply ? 1 : 0)
                      + (Number(t.autoReplyCount) > 0 ? 1 : 0);
                    const timeChatUrl = t.uuid ? `https://online.saby.ru/consultations/${t.uuid}` : '';
                    const isLastOpened = isSameChatTarget({ uuid: t.uuid, url: timeChatUrl, chatId: t.id }, lastOpenedChat);
                    return (
                      <tr key={t.key || `${t.id}:${t.segment || 1}`} className={[t.resumed ? 'is-resumed-row' : '', isLastOpened ? 'is-last-opened-row' : ''].filter(Boolean).join(' ')}>
                        <td className="nowrap">{fmtDateShort(t.day)}</td>
                        <td className="nowrap" title={t.createdAt ? `Создан: ${fmtDateTime(t.createdAt)}` : undefined}>
                          {fmtChatCreatedClock(t.createdAt) || '—'}
                        </td>
                        <td>
                          {t.uuid ? (
                            <ChatOpenLink
                              className="chat-id-chip chat-id-link"
                              href={timeChatUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              mark="compact"
                              title={`Открыть чат #${t.id} в Saby`}
                            >
                              #{t.id}
                            </ChatOpenLink>
                          ) : (
                            <span className="chat-id-chip" title={`Чат #${t.id}`}>#{t.id}</span>
                          )}
                        </td>
                        <td className="time-detail-client" title={[t.client, t.counterparty && t.counterparty !== t.client ? t.counterparty : ''].filter(Boolean).join(' · ') || undefined}>
                          <div className="registry-client-cell">
                            <span>{t.client || '—'}</span>
                            {t.counterparty && t.counterparty !== t.client ? (
                              <span className="registry-company">{t.counterparty}</span>
                            ) : null}
                          </div>
                        </td>
                        <td className="time-detail-operator">
                          {t.operatorName ? (
                            <div className="handoff-person">
                              <span>{t.operatorName}</span>
                              {t.operatorDept ? <span className="handoff-dept">{t.operatorDept}</span> : null}
                            </div>
                          ) : t.operatorUnknown ? (
                            <span
                              className="muted"
                              title="Saby скрыл имя оператора в сгруппированном служебном сообщении"
                            >
                              Не определён
                            </span>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td>
                          <div className={`detail-status-cell${timeStatusCount >= 4 ? ' is-two-col' : ''}`}>
                            {!timeBaseHidden ? <Badge tone={st.tone} dot>{st.label}</Badge> : null}
                            {timeHandoffBadges.map((badge) => (
                              <span key={badge.key} title={badge.title}>
                                <Badge tone={badge.tone} dot>{badge.label}</Badge>
                              </span>
                            ))}
                            {t.resumed ? <Badge tone="orange" dot>Возобновлён</Badge> : null}
                            {t.noReply ? <Badge tone="red" dot>Не ответил</Badge> : null}
                            <AutoReplyBadge timing={t} />
                          </div>
                          {Number(t.sessionsTotal) > 1 || Number(t.segment) > 1 ? (
                            <div className="detail-session-note">
                              Сессия {t.session || t.segment || 1}
                              {Number(t.sessionsTotal) > 1 ? ` из ${t.sessionsTotal}` : ''}
                              {Number(t.operatorSegmentsTotal) > 1
                                ? ` · опер. ${t.operatorSegment || 1}/${t.operatorSegmentsTotal}`
                                : ''}
                            </div>
                          ) : null}
                        </td>
                        <td className="num nowrap" title={timingClientResponseTitle(t)}>
                          {fmtDuration(timingClientResponseSec(t))}
                        </td>
                        <td className="num nowrap">{fmtDuration(t.reactionSec)}</td>
                        <td className="num nowrap">{fmtIteration(t)}</td>
                        <td className="num nowrap" title={timingSolutionTitle(t)}>
                          <SolutionDisplay timing={t} />
                        </td>
                        <td className="time-detail-spacer" aria-hidden="true" />
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {timeFiltered.length > timeFilteredVisible.length ? (
              <div className="load-more-row">
                <span className="pagination-info">
                  Показано {fmtNum(timeFilteredVisible.length)} из {fmtNum(timeFiltered.length)}
                </span>
                <button
                  type="button"
                  className="btn-ghost btn-inline"
                  onClick={() => setTimeVisibleLimit((n) => n + TIME_VISIBLE_STEP)}
                >
                  Показать ещё {fmtNum(Math.min(TIME_VISIBLE_STEP, timeFiltered.length - timeFilteredVisible.length))}
                </button>
              </div>
            ) : null}
          </>
        )}
      </Card>



      {collectOpen ? (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeCollectModal();
          }}
        >
          <div className="modal collect-modal" role="dialog" aria-modal="true" aria-label="Сбор срезов">
            <div className="collect-head">
              <div className="collect-title-row">
                {collectMode !== 'choose' ? (
                  <button
                    type="button"
                    className="collect-icon-btn"
                    onClick={() => {
                      if (!uploading && !reportLoading) {
                        setCollectMode('choose');
                        setReportResult(null);
                        setReportError(null);
                      }
                    }}
                    disabled={uploading || reportLoading}
                    title="Назад к выбору действия"
                  >
                    <ArrowLeft size={17} />
                  </button>
                ) : null}
                <div>
                  <h3 className="collect-title">Сбор срезов</h3>
                  <div className="collect-sub">
                    {collectMode === 'choose'
                      ? 'Выберите действие: загрузить исторические данные или выгрузить отчёт за период'
                      : collectMode === 'upload'
                        ? 'Загрузить данные'
                        : 'Выгрузить отчёт за период'}
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="collect-icon-btn"
                onClick={closeCollectModal}
                disabled={uploading || reportLoading}
                title="Закрыть"
              >
                <X size={18} />
              </button>
            </div>

            {collectMode === 'choose' ? (
              <div className="collect-choice-grid">
                <button
                  type="button"
                  className="collect-choice"
                  onClick={() => setCollectMode('upload')}
                >
                  <span className="collect-choice-icon is-upload"><Upload size={22} /></span>
                  <span className="collect-choice-title">Загрузить данные</span>
                  <span className="collect-choice-text">
                    Приложить XML или XLS(X)-файл (включая печатную форму Saby «Список чатов»):
                    разбор таблицы, анализ колонок и загрузка исторических срезов в дашборд;
                    недостающие в печатной форме метрики дополняются анализом чата по ссылке.
                    Результат попадёт в «Лог загрузок».
                  </span>
                  <span className="collect-choice-link">Выбрать файл →</span>
                </button>
                <button
                  type="button"
                  className="collect-choice"
                  onClick={() => setCollectMode('report')}
                >
                  <span className="collect-choice-icon is-report"><FileText size={22} /></span>
                  <span className="collect-choice-title">Выгрузить отчёт</span>
                  <span className="collect-choice-text">
                    Красивый отчёт за период: новые чаты, просрочки, длительные решения, топы
                    сотрудников; тестовая выгрузка по 2л ЭДО и БП и 2л ИР.
                  </span>
                  <span className="collect-choice-link">Сформировать →</span>
                </button>
              </div>
            ) : null}

            {collectMode === 'upload' ? (
              <div className="collect-body">
                <label className="upload-dropzone">
                  <input
                    type="file"
                    accept=".xml,.xls,.xlsx,.csv"
                    onChange={handleCollectFileChange}
                    disabled={uploading}
                  />
                  <Upload size={22} />
                  <span className="upload-dropzone-title">
                    {uploadFile ? uploadFile.name : 'Приложить XML / XLS(X) / печатную форму «Список чатов»'}
                  </span>
                  <span className="upload-dropzone-sub">
                    {uploadFile
                      ? `${fmtFileSize(uploadFile.size)} · нажмите, чтобы выбрать другой файл`
                      : 'Нажмите для выбора файла'}
                  </span>
                  <span className="upload-dropzone-formats">
                    Форматы: .xml, .xls, .xlsx, .csv · до 25 МБ
                  </span>
                </label>
                {uploadError ? (
                  <div className="collect-error">
                    <AlertTriangle size={14} /> {uploadError}
                  </div>
                ) : null}
                {uploadResult ? (
                  <div className="collect-result">
                    <div className="collect-result-title">
                      <CheckCircle2 size={16} /> {uploadResult.message}
                    </div>
                    <div className="collect-result-grid">
                      <div>
                        <span>Строк в файле</span>
                        <b>{fmtNum(uploadResult.summary?.rows || 0)}</b>
                      </div>
                      <div>
                        <span>Колонок</span>
                        <b>{fmtNum(uploadResult.summary?.columns?.length || 0)}</b>
                      </div>
                      <div>
                        <span>Период данных</span>
                        <b>
                          {uploadResult.summary?.dateRange?.from
                            ? `${uploadResult.summary.dateRange.from}${uploadResult.summary.dateRange.to && uploadResult.summary.dateRange.to !== uploadResult.summary.dateRange.from ? ` — ${uploadResult.summary.dateRange.to}` : ''}`
                            : '—'}
                        </b>
                      </div>
                      <div>
                        <span>Операторов</span>
                        <b>{fmtNum(uploadResult.summary?.operatorsCount || 0)}</b>
                      </div>
                      <div>
                        <span>Загружено срезов</span>
                        <b>{fmtNum(uploadResult.importedSnapshots || 0)}</b>
                      </div>
                      <div>
                        <span>Разбор файла</span>
                        <b>{uploadResult.summary?.parser || '—'}</b>
                      </div>
                    </div>
                    {uploadResult.summary?.formType === 'printedChatList' ? (
                      <div className="collect-result-fields">
                        Печатная форма «Список чатов»: проанализировано чатов{' '}
                        <b>{fmtNum(uploadResult.summary.printedChatList?.enrichedChats || 0)}</b>
                        {' '}из {fmtNum(uploadResult.summary.rows || 0)}
                        {uploadResult.summary.printedChatList?.fallbackChats
                          ? `, по данным формы без доп. анализа ${fmtNum(uploadResult.summary.printedChatList.fallbackChats)}`
                          : ''}
                        {uploadResult.importedChatTimings
                          ? ` · таймингов чатов ${fmtNum(uploadResult.importedChatTimings)}`
                          : ''}
                        {uploadResult.summary.printedChatList?.escalationsCount != null
                          ? ` · эскалаций на 2л: ${fmtNum(uploadResult.summary.printedChatList.escalationsCount)}`
                          : ''}
                        {uploadResult.summary.printedChatList?.anomaliesCount
                          ? ` · пропущено строк-аномалий: ${fmtNum(uploadResult.summary.printedChatList.anomaliesCount)}`
                          : ''}
                        {uploadResult.summary.missingFields?.length
                          ? `. В печатной форме отсутствуют: ${uploadResult.summary.missingFields.join(', ')} — дополнено анализом чата по ссылке.`
                          : ''}
                      </div>
                    ) : null}
                    {uploadResult.summary?.detectedFields?.length ? (
                      <div className="collect-result-fields">
                        Распознанные поля:{' '}
                        {Object.entries(uploadResult.summary.recognizedColumns || {})
                          .map(([role, col]) => `${col}`)
                          .filter(Boolean)
                          .join(', ')}
                      </div>
                    ) : null}
                    {uploadResult.summary?.printedChatList?.enrichmentErrors?.length ? (
                      <div className="collect-result-fields">
                        Не удалось дополнить анализом ({uploadResult.summary.printedChatList.enrichmentErrors.length}):
                        {' '}
                        {uploadResult.summary.printedChatList.enrichmentErrors.slice(0, 5)
                          .map((item) => `№${item.appealId}: ${item.error}`)
                          .join('; ')}
                        {uploadResult.summary.printedChatList.enrichmentErrors.length > 5 ? '…' : ''}
                      </div>
                    ) : null}
                    {uploadResult.importedSnapshots > 0 ? (
                      <div className="collect-result-note">
                        {uploadResult.datasetRebuilt
                          ? 'Датасет пересобран — загруженная история доступна в дашборде.'
                          : 'Срезы сохранены, но пересборка датасета завершилась с ошибкой — проверьте логи.'}{' '}
                        <button type="button" className="btn-ghost btn-inline" onClick={() => window.location.reload()}>
                          Обновить страницу
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <div className="collect-actions">
                  <button type="button" className="btn-ghost" onClick={closeCollectModal} disabled={uploading}>
                    Закрыть
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={submitCollectUpload}
                    disabled={!uploadFile || uploading}
                  >
                    {uploading ? <RefreshCw size={15} className="spin" /> : <Upload size={15} />}
                    {uploading ? 'Загрузка и анализ…' : 'Загрузить и проанализировать'}
                  </button>
                </div>
              </div>
            ) : null}

            {collectMode === 'report' ? (
              <div className="collect-body">
                <div className="collect-hint">
                  Отчёт формируется в формате документа Saby <b>.sabydoc</b> + HTML-предпросмотр.
                  Период: <b>{reportRangeLabel}</b> · линия <b>{reportLineName}</b> ·{' '}
                  <b>{reportGroup || 'все сотрудники линии'}</b>.
                  {reportType === 'test_2l' && reportLineKey === defaultLineKey
                    ? ' Для тестовой выгрузки при выбранной 1-й линии в отчёт войдут обе линии 2л (ЭДО и БП, ИР); выберите 2л линию, чтобы сформировать только по ней.'
                    : ''}
                </div>
                <div className="report-filters">
                  <label className="select-wrap select-wrap-compact">
                    <span className="select-label">Период отчёта</span>
                    <select
                      className="select report-period-select"
                      value={reportPeriod}
                      onChange={(e) => handleReportPeriodChange(e.target.value)}
                    >
                      {PERIOD_OPTIONS.map((p) => (
                        <option key={p.key} value={p.key}>{p.label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="select-wrap select-wrap-compact">
                    <span className="select-label">
                      {reportPeriod === 'day'
                        ? 'Дата'
                        : reportPeriod === 'week'
                          ? 'Неделя'
                          : reportPeriod === 'month'
                            ? 'Месяц'
                            : 'Год'}
                    </span>
                    {reportPeriod === 'year' ? (
                      <select
                        className="select report-anchor-input"
                        value={reportRangeStart.slice(0, 4)}
                        onChange={(e) => handleReportAnchorChange(e.target.value)}
                      >
                        {reportYearOptions.map((y) => (
                          <option key={y} value={y}>{y}</option>
                        ))}
                      </select>
                    ) : (
                      <input
                        className="date-input report-anchor-input"
                        type={reportPeriodOption.inputType}
                        value={reportAnchor}
                        onChange={(e) => handleReportAnchorChange(e.target.value)}
                        aria-label="Дата отчёта"
                      />
                    )}
                  </label>
                  <label className="select-wrap select-wrap-compact">
                    <span className="select-label">Линия</span>
                    <select
                      className="select report-line-select"
                      value={reportLineKey}
                      onChange={(e) => {
                        setReportLineKey(e.target.value);
                        setReportGroup('');
                        setReportResult(null);
                        setReportError(null);
                      }}
                    >
                      {chatLineOptions.map((l) => (
                        <option key={l.folder} value={l.folder}>{l.label || l.name}</option>
                      ))}
                    </select>
                  </label>
                  <label className="select-wrap select-wrap-compact">
                    <span className="select-label">Группа</span>
                    <select
                      className="select report-group-select"
                      value={reportGroup}
                      onChange={(e) => {
                        setReportGroup(e.target.value);
                        setReportResult(null);
                        setReportError(null);
                      }}
                    >
                      <option value="">Все сотрудники линии</option>
                      {reportGroupOptions.map((g) => (
                        <option key={g} value={g}>{g}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="report-type-grid">
                  <button
                    type="button"
                    className={`report-card ${reportType === 'main' ? 'is-active' : ''}`}
                    onClick={() => {
                      setReportType('main');
                      setReportResult(null);
                      setReportError(null);
                    }}
                  >
                    <span className="report-card-icon"><FileText size={20} /></span>
                    <span className="report-card-content">
                      <b>Основной отчёт за период</b>
                      <small>
                        Новые чаты, просроченные (итерация больше 5 минут), длительные (решение больше 20 минут),
                        средние время реакции/итерации/решения, тепловая карта нагрузки по часам, чаты с числом
                        итераций больше 3, топ сотрудников по закрытым чатам и скорости решения.
                      </small>
                    </span>
                    <span className="report-card-radio" />
                  </button>
                  <button
                    type="button"
                    className={`report-card ${reportType === 'test_2l' ? 'is-active' : ''}`}
                    onClick={() => {
                      setReportType('test_2l');
                      setReportResult(null);
                      setReportError(null);
                    }}
                  >
                    <span className="report-card-icon"><FileSpreadsheet size={20} /></span>
                    <span className="report-card-content">
                      <b>Тестовая выгрузка · 2л ИР, ЭДО и БП</b>
                      <small>
                        Детализация по 2л ИР и 2л ЭДО и БП (или по выбранной линии 2л): по каждому сотруднику —
                        обработанные чаты, сессии, время реакции / итерации / решения и доля решений ≤ 20 минут,
                        длительные чаты под катом. Для анализа корректности руководителем 2л.
                      </small>
                    </span>
                    <span className="report-card-radio" />
                  </button>
                </div>
                {reportError ? (
                  <div className="collect-error">
                    <AlertTriangle size={14} /> {reportError}
                  </div>
                ) : null}
                {reportResult ? (
                  <div className="report-result">
                    <div className="report-result-head">
                      <span><CheckCircle2 size={15} /> {reportResult.title}</span>
                      <span className="muted">{reportResult.filename}</span>
                    </div>
                    {reportResult.shareUrl ? (
                      <div className="report-share">
                        <div className="report-share-label">
                          <Link2 size={14} /> Ссылка для коллег — откроется в браузере на любом устройстве в вашей сети
                        </div>
                        <div className="report-share-row">
                          <input
                            type="text"
                            readOnly
                            value={reportResult.shareUrl}
                            onFocus={(e) => e.target.select()}
                            aria-label="Публичная ссылка на HTML-отчёт"
                          />
                          <button
                            type="button"
                            className="btn-ghost"
                            onClick={() => copyReportLink(reportResult.shareUrl)}
                          >
                            {reportLinkCopied === 'copied' ? <Check size={15} /> : <Copy size={15} />}
                            {reportLinkCopied === 'copied'
                              ? 'Скопировано'
                              : reportLinkCopied === 'manual' ? 'Выделено — нажмите Ctrl+C' : 'Копировать'}
                          </button>
                          <a
                            className="btn-ghost"
                            href={reportResult.shareUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            <ExternalLink size={15} /> Открыть
                          </a>
                        </div>
                        <div className="report-share-note">
                          Ссылка работает, пока запущен dev-сервер. Если коллега не может открыть её —
                          проверьте, что вы в одной сети и Windows Firewall разрешает входящие подключения
                          для Node.js (порт 5173).
                          {reportResult.shareSabydocUrl ? (
                            <>
                              {' '}Ссылка на файл .sabydoc:{' '}
                              <a href={reportResult.shareSabydocUrl} target="_blank" rel="noopener noreferrer">
                                {reportResult.shareSabydocUrl}
                              </a>
                            </>
                          ) : null}
                        </div>
                      </div>
                    ) : reportResult.shareError ? (
                      <div className="collect-error">
                        <AlertTriangle size={14} /> Не удалось сохранить отчёт для общей ссылки: {reportResult.shareError}
                      </div>
                    ) : null}
                    <div className="report-preview">
                      <iframe title="Предпросмотр отчёта" srcDoc={reportResult.html} />
                    </div>
                  </div>
                ) : null}
                <div className="collect-actions">
                  <button type="button" className="btn-ghost" onClick={closeCollectModal} disabled={reportLoading}>
                    Закрыть
                  </button>
                  {reportResult ? (
                    <>
                      <button type="button" className="btn-ghost" onClick={() => saveReportSabydoc(reportResult)}>
                        <Download size={15} /> Скачать .sabydoc
                      </button>
                      <button type="button" className="btn-ghost" onClick={() => saveReportHtml(reportResult)}>
                        <FileText size={15} /> Скачать HTML
                      </button>
                    </>
                  ) : null}
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={submitCollectReport}
                    disabled={reportLoading}
                  >
                    {reportLoading ? <RefreshCw size={15} className="spin" /> : <Download size={15} />}
                    {reportLoading ? 'Формируем отчёт…' : 'Сформировать отчёт'}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}


