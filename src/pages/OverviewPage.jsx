import { useMemo, useState } from 'react';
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
  Clock,
  MessageSquare,
  Stethoscope,
  Timer,
} from 'lucide-react';
import {
  CATEGORY_KEYS,
  CATEGORY_META,
  CHAT_METRICS,
} from '../lib/constants';
import { buildPeriodTrend, useViolationSummary } from '../lib/analytics';
import { fmtDateTime, fmtNum, initials, pct } from '../lib/format';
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

function deltaVs(prev, cur) {
  if (!prev || prev === 0) return null;
  return Math.round(((cur - prev) / prev) * 100);
}

export default function OverviewPage({ dataset, onNavigate }) {
  const periods = dataset.violations.periods || [];
  const [periodKey, setPeriodKey] = useState(periods.at(-1)?.key || '');

  const periodIndex = Math.max(
    0,
    periods.findIndex((p) => p.key === periodKey),
  );
  const period = periods[periodIndex] || periods.at(-1) || null;
  const prevPeriod = periodIndex > 0 ? periods[periodIndex - 1] : null;
  const summary = useViolationSummary(period);

  const trend = useMemo(
    () =>
      buildPeriodTrend(periods).map((row) => ({
        ...row,
        fullLabel: row.fullLabel,
      })),
    [periods],
  );

  const chatSnapshots = dataset.chats.snapshots || [];
  const latestSnap = chatSnapshots.at(-1) || null;
  const chatTotals = latestSnap?.totals || null;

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
        subtitle={`Период: ${period.label} · данные по событиям и последний срез чатов`}
        actions={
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
        }
      />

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
              Последний срез: {latestSnap ? fmtDateTime(latestSnap.ts.replace(' ', 'T')) : 'нет данных'}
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
    </div>
  );
}
