import { useEffect, useRef, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, Inbox } from 'lucide-react';
import { fmtNum, pct } from '../lib/format';

export function Card({ className = '', children, ...rest }) {
  return (
    <section className={`card ${className}`} {...rest}>
      {children}
    </section>
  );
}

export function CardHeader({ title, subtitle, actions }) {
  return (
    <div className="card-header">
      <div>
        <h3 className="card-title">{title}</h3>
        {subtitle ? <p className="card-subtitle">{subtitle}</p> : null}
      </div>
      {actions ? <div className="card-actions">{actions}</div> : null}
    </div>
  );
}

export function PageHeader({ eyebrow, title, subtitle, actions }) {
  return (
    <header className="page-header">
      <div>
        {eyebrow ? <div className="page-eyebrow">{eyebrow}</div> : null}
        <h1 className="page-title">{title}</h1>
        {subtitle ? <p className="page-subtitle">{subtitle}</p> : null}
      </div>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </header>
  );
}

export function HelpTip({ text }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const handleOutside = (event) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target)) setOpen(false);
    };
    const handleKey = (event) => {
      if (event.key === 'Escape') setOpen(false);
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

  if (!text) return null;

  const toggle = (event) => {
    event.preventDefault();
    event.stopPropagation();
    setOpen((v) => !v);
  };

  return (
    <span className="help-tip-wrap" ref={wrapRef}>
      <span
        className={`help-tip ${open ? 'is-open' : ''}`}
        role="button"
        tabIndex={0}
        aria-label={`Пояснение: ${text}`}
        aria-expanded={open}
        title=""
        onClick={toggle}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            toggle(event);
          } else if (event.key === 'Escape') {
            setOpen(false);
          }
        }}
      >
        ?
      </span>
      {open ? (
        <span className="help-tip-pop" role="tooltip">{text}</span>
      ) : null}
    </span>
  );
}

export function StatCard({
  label,
  value,
  valueExtra,
  valueExtraTitle,
  hint,
  help,
  icon: Icon,
  color = '#7c8cff',
  delta,
  footer,
  sticker = null,
  onClick,
  title,
  ariaLabel,
  active = false,
}) {
  const goodUp = delta?.goodWhenUp ?? true;
  const isGood = delta ? (delta.value >= 0 ? goodUp : !goodUp) : true;
  const stickerNode = sticker && Icon ? (
    <span className="stat-sticker" aria-hidden="true" style={{ color }}>
      <span className="stat-sticker-glyph">
        <Icon strokeWidth={1.4} />
      </span>
    </span>
  ) : null;
  const inner = (
    <>
      <div className="stat-top">
        <span className="stat-label">
          {label}
          {help ? <HelpTip text={help} /> : null}
        </span>
        {Icon ? (
          <span
            className={`stat-icon ${stickerNode ? 'is-sticker-source' : ''}`}
            style={{ color, background: `${color}1f` }}
            aria-hidden={stickerNode ? 'true' : undefined}
          >
            <Icon size={18} strokeWidth={2} />
          </span>
        ) : null}
      </div>
      <div className="stat-value">
        <span className="stat-value-main">{value}</span>
        {valueExtra ? (
          <span className="stat-value-extra" title={valueExtraTitle || undefined}>{valueExtra}</span>
        ) : null}
      </div>
      <div className="stat-foot">
        {delta ? (
          <span className={`stat-delta ${isGood ? 'is-good' : 'is-bad'}`}>
            {delta.value >= 0 ? <ArrowUpRight size={14} /> : <ArrowDownRight size={14} />}
            {delta.value > 0 ? '+' : ''}
            {delta.value}%
            <span className="stat-delta-label">{delta.label}</span>
          </span>
        ) : null}
        {hint ? <span className="stat-hint">{hint}</span> : null}
      </div>
      {footer ? <div className="stat-footer">{footer}</div> : null}
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        className={`stat-card is-clickable ${sticker ? 'has-sticker' : ''} ${active ? 'is-active-filter' : ''}`}
        onClick={onClick}
        title={title}
        aria-label={ariaLabel || title || `${label}: ${value}`}
        aria-pressed={active}
      >
        {stickerNode}
        {inner}
      </button>
    );
  }

  return (
    <div className={`stat-card ${sticker ? 'has-sticker' : ''}`} title={title}>
      {stickerNode}
      {inner}
    </div>
  );
}

export function Badge({ children, tone = 'neutral', dot = false }) {
  return (
    <span className={`badge badge-${tone}`}>
      {dot ? <span className="badge-dot" /> : null}
      {children}
    </span>
  );
}

export function CategoryBadge({ meta }) {
  if (!meta) return null;
  return (
    <span className="category-badge">
      <span className="category-dot" style={{ background: meta.color }} />
      {meta.short}
    </span>
  );
}

export function ChartLegend({ items }) {
  return (
    <div className="chart-legend">
      {items.map((item) => (
        <span className="chart-legend-item" key={item.label}>
          <span className="chart-legend-dot" style={{ background: item.color }} />
          {item.label}
        </span>
      ))}
    </div>
  );
}

export function ChartTooltip({ active, payload, label, title, valueFormatter = fmtNum }) {
  if (!active || !payload || !payload.length) return null;
  return (
    <div className="chart-tooltip">
      <div className="chart-tooltip-title">{title ?? label}</div>
      {payload.map((item) => {
        const color = item.color || item.payload?.fill || item.payload?.color;
        return (
          <div className="chart-tooltip-row" key={`${item.dataKey ?? item.name}`}>
            <span className="chart-tooltip-dot" style={{ background: color }} />
            <span className="chart-tooltip-name">{item.name}</span>
            <span className="chart-tooltip-value">{valueFormatter(item.value)}</span>
          </div>
        );
      })}
    </div>
  );
}

export function ProgressBar({ value, color = '#7c8cff', height = 6 }) {
  return (
    <div className="progress" style={{ height }}>
      <div
        className="progress-fill"
        style={{ width: `${Math.max(0, Math.min(100, value))}%`, background: color }}
      />
    </div>
  );
}

export function EmptyState({ title = 'Нет данных', text }) {
  return (
    <div className="empty-state">
      <Inbox size={28} />
      <div className="empty-title">{title}</div>
      {text ? <div className="empty-text">{text}</div> : null}
    </div>
  );
}

export function MetricPill({ label, value, color }) {
  return (
    <div className="metric-pill">
      <span className="metric-pill-dot" style={{ background: color }} />
      <span className="metric-pill-label">{label}</span>
      <span className="metric-pill-value">{value}</span>
    </div>
  );
}

export { fmtNum, pct };
