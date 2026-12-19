import { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { anchorFromDay, dayFromDate, rangeForAnchor } from '../lib/chatFilters';
import { fmtDate, fmtRange } from '../lib/format';

const WEEKDAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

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

function monthLabelRu(ym) {
  const [y, m] = String(ym).split('-').map(Number);
  if (!y || !m) return String(ym);
  const d = new Date(Date.UTC(y, m - 1, 1));
  return d.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' });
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

export function formatPeriodRangeLabel(startDay, endDay) {
  if (!startDay) return '—';
  const end = endDay || startDay;
  return startDay === end ? fmtDate(startDay) : fmtRange(startDay, end);
}

function statusClassOf(status) {
  if (status === 'none') return 'has-none';
  if (status === 'partial') return 'has-partial';
  if (status === 'night_gap') return 'has-night';
  return '';
}

function legendDotClassOf(status) {
  if (status === 'none') return 'has-none';
  if (status === 'partial') return 'has-partial';
  if (status === 'night_gap') return 'has-night';
  return 'is-full';
}

const DEFAULT_LABELS = {
  none: 'данных нет',
  partial: 'неполные данные',
  night_gap: 'нет ночных данных',
  full: 'данные за весь день',
};

/**
 * Выбор календарного периода (диапазона дат) с пресетами «День / Неделя / Месяц»
 * и месячной сеткой. Используется в МПСП на «Сводке» и в фильтре «Период» «Чатов».
 */
export default function PeriodRangePicker({
  value,
  latestDay,
  onChange,
  statusOf = () => 'full',
  statusLabels = DEFAULT_LABELS,
  legend = null,
  hint = 'Первый клик — начало периода, второй — конец.',
  dialogLabel = 'Выбор периода',
  presets = [
    { kind: 'day', label: 'День', title: 'Последний закрытый день' },
    { kind: 'week', label: 'Неделя', title: 'Неделя с выбранным днём (пн–вс)' },
    { kind: 'month', label: 'Месяц', title: 'Месяц выбранного дня' },
  ],
}) {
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
  const label = startDay ? formatPeriodRangeLabel(rangeFrom, rangeTo) : 'Выберите период';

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

  const cells = useMemo(() => buildMonthCells(viewMonth), [viewMonth]);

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
        <div className="mpsp-period-pop" role="dialog" aria-label={dialogLabel}>
          <div className="mpsp-cal-presets">
            {presets.map((preset) => (
              <button
                key={preset.kind}
                type="button"
                onClick={() => handlePreset(preset.kind)}
                title={preset.title}
              >
                {preset.label}
              </button>
            ))}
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
            {WEEKDAYS.map((weekday) => (
              <span key={weekday}>{weekday}</span>
            ))}
          </div>

          <div className="mpsp-cal-grid">
            {cells.map((cell) => {
              if (cell.empty) return <span key={cell.key} className="mpsp-cal-day is-empty" aria-hidden="true" />;
              const status = statusOf(cell.day) || 'full';
              const dayStatusClass = statusClassOf(status);
              const statusTitle = statusLabels?.[status] || statusLabels?.full || '';
              const isEdge = cell.day === rangeFrom || cell.day === rangeTo;
              const isInRange = Boolean(rangeFrom && rangeTo && cell.day > rangeFrom && cell.day < rangeTo);
              return (
                <button
                  key={cell.key}
                  type="button"
                  className={`mpsp-cal-day ${dayStatusClass} ${isEdge ? 'is-edge' : ''} ${isInRange ? 'in-range' : ''}`}
                  onClick={() => handleDayClick(cell.day)}
                  title={statusTitle ? `${fmtDate(cell.day)} — ${statusTitle}` : fmtDate(cell.day)}
                  aria-pressed={Boolean(isEdge || isInRange)}
                >
                  <span>{cell.num}</span>
                  {dayStatusClass ? (
                    <i className={`mpsp-cal-mark ${dayStatusClass}`} aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
          </div>

          {legend?.length ? (
            <div className="mpsp-cal-legend">
              {legend.map((item) => (
                <span key={item.status}>
                  <i className={`mpsp-cal-dot ${legendDotClassOf(item.status)}`} />
                  {item.label}
                </span>
              ))}
            </div>
          ) : null}
          {hint ? <div className="mpsp-cal-hint">{hint}</div> : null}
        </div>
      ) : null}
    </div>
  );
}
