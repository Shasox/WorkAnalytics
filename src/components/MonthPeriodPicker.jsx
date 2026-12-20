import { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { fmtNum } from '../lib/format';

const MONTH_SHORT = ['Янв', 'Фев', 'Мар', 'Апр', 'Май', 'Июн', 'Июл', 'Авг', 'Сен', 'Окт', 'Ноя', 'Дек'];
const MONTH_FULL = [
  'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
  'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь',
];

function yearOfKey(key) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(key || ''));
  return m ? Number(m[1]) : new Date().getFullYear();
}

function eventsWord(count) {
  const n = Math.abs(Number(count) || 0);
  const mod100 = n % 100;
  const mod10 = n % 10;
  if (mod100 > 10 && mod100 < 20) return 'событий';
  if (mod10 === 1) return 'событие';
  if (mod10 >= 2 && mod10 <= 4) return 'события';
  return 'событий';
}

/**
 * Выбор месяца отчётного периода в том же формате, что и календарь МПСП:
 * кнопка «Период» + попап с навигацией по годам и сеткой месяцев.
 * Используется в виджете «Отсутствия» на «Сводке» (данные помесячные,
 * поэтому выбор одного месяца без усреднения).
 */
export default function MonthPeriodPicker({
  value,
  periods = [],
  onChange,
  showLabel = true,
  dialogLabel = 'Выбор периода отсутствий',
}) {
  const selected = periods.find((p) => p.key === value) || periods.at(-1) || null;
  const [open, setOpen] = useState(false);
  const [viewYear, setViewYear] = useState(() => yearOfKey(selected?.key));
  const wrapRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setOpen(false);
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

  const byKey = useMemo(() => new Map(periods.map((p) => [p.key, p])), [periods]);
  const toggleOpen = () => {
    if (!open) setViewYear(yearOfKey(selected?.key));
    setOpen((prev) => !prev);
  };
  const pick = (key) => {
    if (!byKey.has(key)) return;
    onChange(key);
    setOpen(false);
  };

  return (
    <div className="mpsp-period-picker month-period-picker" ref={wrapRef}>
      {showLabel ? <span className="select-label">Период</span> : null}
      <button
        type="button"
        className={`mpsp-period-btn ${open ? 'is-open' : ''}`}
        onClick={toggleOpen}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <CalendarDays size={14} />
        <span className="mpsp-period-btn-label">{selected?.label || 'Выберите период'}</span>
        <ChevronDown size={14} className="mpsp-period-btn-chevron" />
      </button>

      {open ? (
        <div className="mpsp-period-pop month-period-pop" role="dialog" aria-label={dialogLabel}>
          <div className="mpsp-cal-presets">
            <button
              type="button"
              onClick={() => {
                const latest = periods.at(-1);
                if (latest) pick(latest.key);
              }}
              disabled={!periods.length}
            >
              Последний доступный
            </button>
          </div>

          <div className="mpsp-cal-nav">
            <button
              type="button"
              className="mpsp-cal-nav-btn"
              onClick={() => setViewYear((y) => y - 1)}
              aria-label="Предыдущий год"
            >
              <ChevronLeft size={15} />
            </button>
            <span className="mpsp-cal-month">{viewYear} г.</span>
            <button
              type="button"
              className="mpsp-cal-nav-btn"
              onClick={() => setViewYear((y) => y + 1)}
              aria-label="Следующий год"
            >
              <ChevronRight size={15} />
            </button>
          </div>

          <div className="month-period-grid" role="grid" aria-label={`Месяцы ${viewYear} года`}>
            {MONTH_SHORT.map((label, index) => {
              const key = `${viewYear}-${String(index + 1).padStart(2, '0')}`;
              const period = byKey.get(key) || null;
              const isActive = selected?.key === key;
              const title = period
                ? `${period.label} — ${fmtNum(period.totalEvents)} ${eventsWord(period.totalEvents)}`
                : `${MONTH_FULL[index]} ${viewYear} — нет данных`;
              return (
                <button
                  key={key}
                  type="button"
                  className={`mpsp-cal-day month-period-btn ${isActive ? 'is-edge' : ''} ${period ? '' : 'is-unavailable'}`}
                  onClick={() => pick(key)}
                  disabled={!period}
                  title={title}
                  aria-pressed={isActive}
                  aria-label={title}
                >
                  <span>{label}</span>
                  <em>{period ? fmtNum(period.totalEvents) : '—'}</em>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
