import { useEffect, useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  AlertTriangle,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Clock,
  RefreshCw,
  Search,
  Timer,
} from 'lucide-react';
import {
  Card,
  CardHeader,
  ChartTooltip,
  EmptyState,
  PageHeader,
  ProgressBar,
  StatCard,
} from '../components/ui';
import { fmtDate, fmtDateTime, fmtDayLabel, fmtNum, initials } from '../lib/format';

const PAGE_SIZE = 12;

const TYPE_META = {
  late_start: { label: 'Опоздание на смену', short: 'Опоздание', color: '#fb7185' },
  early_end: { label: 'Ранний уход', short: 'Ранний уход', color: '#fbbf24' },
  early_start: { label: 'Раннее начало', short: 'Раннее начало', color: '#a78bfa' },
  late_end: { label: 'Позднее окончание', short: 'Позднее окончание', color: '#a78bfa' },
  lunch_long: { label: 'Долгий обед', short: 'Долгий обед', color: '#60a5fa' },
  lunch_missing: { label: 'Обед не найден', short: 'Обед не найден', color: '#60a5fa' },
  long_pause: { label: 'Долгая пауза', short: 'Долгая пауза', color: '#fb923c' },
};
const TYPE_ORDER = Object.keys(TYPE_META);
const NUTRITION_TYPES = new Set(['lunch_long', 'lunch_missing', 'long_pause']);

function fmtMinutes(min) {
  if (min == null || !Number.isFinite(Number(min))) return '—';
  const total = Math.round(Number(min));
  const normalized = ((total % 1440) + 1440) % 1440;
  const hh = String(Math.floor(normalized / 60)).padStart(2, '0');
  const mm = String(normalized % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function fmtWindow(start, end) {
  if (start == null && end == null) return '—';
  return `${fmtMinutes(start)}–${fmtMinutes(end)}`;
}

export default function ScheduleViolationsPage({ dataset, onSync, syncing = false }) {
  const sv = dataset.scheduleViolations || {};
  const days = useMemo(
    () => [...(sv.days || [])].sort((a, b) => String(a.date).localeCompare(String(b.date))),
    [sv.days],
  );
  const violations = sv.violations || [];
  const thresholds = sv.thresholds || {};
  const latestDay = days.at(-1)?.date || '';

  const [dayFilter, setDayFilter] = useState('auto');
  const [groupFilter, setGroupFilter] = useState('all');
  const [severityFilter, setSeverityFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);

  const selectedDay = dayFilter === 'auto'
    ? latestDay
    : dayFilter === 'all'
      ? 'all'
      : days.some((d) => d.date === dayFilter)
        ? dayFilter
        : latestDay;

  useEffect(() => {
    setPage(1);
  }, [selectedDay, groupFilter, severityFilter, typeFilter, query]);

  const groups = useMemo(() => {
    const set = new Set();
    for (const v of violations) if (v.group) set.add(v.group);
    return [...set].sort((a, b) => a.localeCompare(b, 'ru'));
  }, [violations]);

  const dayScoped = useMemo(
    () => (selectedDay === 'all' ? violations : violations.filter((v) => v.date === selectedDay)),
    [violations, selectedDay],
  );

  const baseForTypes = useMemo(() => dayScoped.filter((v) => (
    (groupFilter === 'all' || v.group === groupFilter)
    && (severityFilter === 'all' || v.severity === severityFilter)
  )), [dayScoped, groupFilter, severityFilter]);

  const typeCounts = useMemo(() => {
    const counts = { all: baseForTypes.length };
    for (const key of TYPE_ORDER) counts[key] = 0;
    for (const v of baseForTypes) counts[v.type] = (counts[v.type] || 0) + 1;
    return counts;
  }, [baseForTypes]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = baseForTypes.filter((v) => {
      if (typeFilter !== 'all') {
        if (typeFilter === 'nutrition') {
          if (!NUTRITION_TYPES.has(v.type)) return false;
        } else if (v.type !== typeFilter) {
          return false;
        }
      }
      if (!q) return true;
      return `${v.employee} ${v.group} ${v.dept} ${v.title} ${v.text} ${v.date}`.toLowerCase().includes(q);
    });
    return [...list].sort((a, b) => (
      String(b.date).localeCompare(String(a.date))
      || (a.severity === b.severity ? 0 : a.severity === 'violation' ? -1 : 1)
      || String(a.employee).localeCompare(String(b.employee), 'ru')
      || String(a.time || '').localeCompare(String(b.time || ''))
    ));
  }, [baseForTypes, typeFilter, query]);

  const metrics = useMemo(() => {
    let violationsCount = 0;
    let checks = 0;
    let late = 0;
    let earlyEnd = 0;
    let nutrition = 0;
    const employees = new Set();
    for (const v of filtered) {
      if (v.severity === 'check') checks += 1;
      else violationsCount += 1;
      if (v.severity === 'violation') employees.add(v.employeeId || v.employee);
      if (v.type === 'late_start') late += 1;
      if (v.type === 'early_end') earlyEnd += 1;
      if (NUTRITION_TYPES.has(v.type)) nutrition += 1;
    }
    return {
      violationsCount, checks, late, earlyEnd, nutrition,
      employees: employees.size,
    };
  }, [filtered]);

  const dayScopeTotals = useMemo(() => {
    const scope = selectedDay === 'all' ? days : days.filter((d) => d.date === selectedDay);
    const sum = (key) => scope.reduce((acc, d) => acc + (Number(d[key]) || 0), 0);
    return {
      days: scope.length,
      scheduled: sum('scheduled'),
      withActivity: sum('withActivity'),
      employeesTotal: sum('employeesTotal'),
      errors: sum('errors'),
    };
  }, [days, selectedDay]);

  const byGroup = useMemo(() => {
    const map = new Map();
    for (const v of filtered) {
      const name = v.group || 'Без подразделения';
      map.set(name, (map.get(name) || 0) + 1);
    }
    return [...map.entries()]
      .map(([name, count]) => ({
        name,
        label: name.replace(/^Группа /, ''),
        count,
      }))
      .sort((a, b) => b.count - a.count);
  }, [filtered]);

  const byType = useMemo(() => {
    const map = new Map();
    for (const v of filtered) map.set(v.type, (map.get(v.type) || 0) + 1);
    return [...map.entries()]
      .map(([type, count]) => ({
        type,
        count,
        label: TYPE_META[type]?.label || type,
        color: TYPE_META[type]?.color || '#7c8cff',
      }))
      .sort((a, b) => b.count - a.count);
  }, [filtered]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const pageItems = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
  const from = filtered.length ? (safePage - 1) * PAGE_SIZE + 1 : 0;
  const to = Math.min(filtered.length, safePage * PAGE_SIZE);
  const maxType = Math.max(1, ...byType.map((t) => t.count));

  const selectedDayMeta = days.find((d) => d.date === selectedDay) || null;
  const scopeLabel = selectedDay === 'all'
    ? `Все дни (${days.length})`
    : `${fmtDayLabel(selectedDay)}${selectedDayMeta?.complete === false ? ' · день идёт' : ''}`;

  const typeChips = [
    { key: 'all', label: 'Все', count: typeCounts.all, color: '#7c8cff' },
    ...TYPE_ORDER.map((key) => ({
      key,
      label: TYPE_META[key].short,
      count: typeCounts[key] || 0,
      color: TYPE_META[key].color,
    })),
  ];

  const pageHeader = (
    <PageHeader
      eyebrow="Контроль рабочего графика"
      title="Нарушения"
      subtitle="Опоздания на смену, ранние уходы, обед и длительные паузы по активности в Saby"
      actions={(
        <button type="button" className="btn-primary" onClick={onSync} disabled={syncing}>
          <RefreshCw size={14} className={syncing ? 'spin' : ''} />
          {syncing ? 'Обновление…' : 'Обновить'}
        </button>
      )}
    />
  );

  if (!days.length) {
    return (
      <div className="page">
        {pageHeader}
        <Card>
          <EmptyState
            title="Нет данных по нарушениям графика"
            text="Нажмите «Обновить», чтобы собрать активность сотрудников из Saby, или выполните npm run schedule:sync."
          />
        </Card>
        <div className="page-note">
          <AlertTriangle size={14} />
          Анализ идёт по скрипту нарушений графика: опоздание на смену, ранний уход, обед,
          длительные паузы; отклонения больше 50 минут помечаются «Проверить рабочее время».
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      {pageHeader}

      <Card className="filter-card">
        <div className="filter-bar">
          <div className="schedule-filters-left">
            <label className="select-wrap select-wrap-compact">
              <span className="select-label">День</span>
              <select
                className="select"
                value={selectedDay}
                onChange={(e) => setDayFilter(e.target.value)}
              >
                <option value="all">Все дни ({days.length})</option>
                {[...days].reverse().map((d) => (
                  <option key={d.date} value={d.date}>
                    {fmtDayLabel(d.date)} · нарушений {fmtNum(d.violations)}, на проверку {fmtNum(d.checks)}
                  </option>
                ))}
              </select>
            </label>
            <label className="select-wrap select-wrap-compact">
              <span className="select-label">Подразделение</span>
              <select
                className="select"
                value={groupFilter}
                onChange={(e) => setGroupFilter(e.target.value)}
              >
                <option value="all">Все подразделения</option>
                {groups.map((g) => (
                  <option key={g} value={g}>{g}</option>
                ))}
              </select>
            </label>
            <label className="select-wrap select-wrap-compact">
              <span className="select-label">Статус</span>
              <select
                className="select"
                value={severityFilter}
                onChange={(e) => setSeverityFilter(e.target.value)}
              >
                <option value="all">Все</option>
                <option value="violation">Нарушения</option>
                <option value="check">Проверить рабочее время</option>
              </select>
            </label>
          </div>
          <div className="search-box">
            <Search size={15} />
            <input
              type="search"
              placeholder="Поиск по сотруднику, подразделению, нарушению…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>
        <div className="filter-tabs filter-tabs-inline" style={{ marginTop: 12, marginBottom: 0 }}>
          {typeChips.map((chip) => (
            <button
              key={chip.key}
              type="button"
              className={`filter-tab ${typeFilter === chip.key ? 'is-active' : ''}`}
              onClick={() => setTypeFilter(chip.key)}
            >
              <span className="filter-tab-dot" style={{ background: chip.color }} />
              {chip.label}
              <span>{fmtNum(chip.count)}</span>
            </button>
          ))}
        </div>
        <div className="filter-hint" style={{ marginTop: 10 }}>
          {scopeLabel}
          {' · '}сотрудников с графиком: {fmtNum(dayScopeTotals.scheduled)}
          {' · '}с активностью: {fmtNum(dayScopeTotals.withActivity)}
          {dayScopeTotals.errors ? ` · ошибок API: ${fmtNum(dayScopeTotals.errors)}` : ''}
          {sv.lastUpdatedAt ? ` · обновлено ${fmtDateTime(sv.lastUpdatedAt)}` : ''}
        </div>
      </Card>

      <div className="stats-grid stats-grid-5">
        <StatCard
          label="Нарушения"
          value={fmtNum(metrics.violationsCount)}
          icon={AlertTriangle}
          color="#fb7185"
          hint={`${fmtNum(metrics.employees)} сотрудников`}
          help="Отклонения сверх допуска: опоздание/ранний уход более 5 минут, обед дольше 61 минуты или не найден, пауза дольше 11 минут (до 50 минут отклонения)"
        />
        <StatCard
          label="Требуют проверки"
          value={fmtNum(metrics.checks)}
          icon={Search}
          color="#a78bfa"
          hint="отклонение больше 50 мин"
          help="Сильные отклонения от графика: отмечаются как «Проверить рабочее время» и не считаются обычным нарушением"
        />
        <StatCard
          label="Опоздания на смену"
          value={fmtNum(metrics.late)}
          icon={Clock}
          color="#fbbf24"
          hint="начало позже графика"
        />
        <StatCard
          label="Ранние уходы"
          value={fmtNum(metrics.earlyEnd)}
          icon={Clock}
          color="#fb923c"
          hint="окончание раньше графика"
        />
        <StatCard
          label="Обед и паузы"
          value={fmtNum(metrics.nutrition)}
          icon={Timer}
          color="#60a5fa"
          hint="обед > 61 мин · пауза > 11 мин"
        />
      </div>

      <div className="grid grid-2">
        <Card>
          <CardHeader title="По подразделениям" subtitle={scopeLabel} />
          {byGroup.length === 0 ? (
            <EmptyState title="Нет нарушений" text="За выбранные фильтры нарушений нет." />
          ) : (
            <div className="chart-box" style={{ height: Math.max(260, Math.min(420, byGroup.length * 34 + 60)) }}>
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={byGroup}
                  layout="vertical"
                  margin={{ top: 4, right: 20, bottom: 0, left: 4 }}
                  barCategoryGap="26%"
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
                    width={150}
                    tick={{ fill: '#c7d0e6', fontSize: 11.5 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: 'rgba(124,140,255,0.07)' }}
                    content={<ChartTooltip />}
                  />
                  <Bar
                    isAnimationActive={false}
                    dataKey="count"
                    name="Нарушений"
                    fill="#fb7185"
                    radius={[0, 5, 5, 0]}
                    maxBarSize={22}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </Card>

        <Card>
          <CardHeader title="По типам нарушений" subtitle={scopeLabel} />
          {byType.length === 0 ? (
            <EmptyState title="Нет нарушений" />
          ) : (
            <div className="type-list">
              {byType.map((item) => (
                <div className="type-row" key={item.type}>
                  <div className="type-row-head">
                    <span className="type-name">{item.label}</span>
                    <span className="type-count">{item.count}</span>
                  </div>
                  <ProgressBar value={(item.count / maxType) * 100} color={item.color} height={6} />
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      <Card className="table-card">
        <CardHeader
          title="Список нарушений"
          subtitle={`Показано ${from}–${to} из ${fmtNum(filtered.length)} · ${scopeLabel}`}
        />
        {pageItems.length === 0 ? (
          <EmptyState
            title="Ничего не найдено"
            text="За выбранный день и фильтры нарушений графика нет. Можно выбрать другой день или снять фильтры."
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table schedule-table">
              <thead>
                <tr>
                  <th>Дата</th>
                  <th>Сотрудник</th>
                  <th>Подразделение</th>
                  <th>Нарушение</th>
                  <th>Детали</th>
                  <th>План</th>
                  <th>Факт</th>
                </tr>
              </thead>
              <tbody>
                {pageItems.map((v) => {
                  const meta = TYPE_META[v.type] || { short: v.title, color: '#7c8cff' };
                  return (
                    <tr key={v.id}>
                      <td className="nowrap">
                        <span className="nowrap">{fmtDate(v.date)}</span>
                      </td>
                      <td>
                        <div className="person-cell">
                          <span className="avatar avatar-sm">{initials(v.employee)}</span>
                          <div className="schedule-person-text">
                            <span className="person-name">{v.employee || '—'}</span>
                            {v.position ? <span className="schedule-person-sub">{v.position}</span> : null}
                          </div>
                        </div>
                      </td>
                      <td className="muted">{v.group || '—'}</td>
                      <td>
                        <div className="schedule-violation-cell">
                          <span
                            className="schedule-type-tag"
                            style={{
                              color: meta.color,
                              background: `${meta.color}18`,
                              borderColor: `${meta.color}3d`,
                            }}
                          >
                            <span className="badge-dot" style={{ background: meta.color }} />
                            {meta.short}
                          </span>
                          {v.severity === 'check' ? (
                            <span className="badge badge-violet">Проверить</span>
                          ) : null}
                        </div>
                      </td>
                      <td className="schedule-detail-cell">{v.text || '—'}</td>
                      <td className="nowrap">{fmtWindow(v.planStart, v.planEnd)}</td>
                      <td className="nowrap">{fmtWindow(v.factStart, v.factEnd)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {filtered.length > PAGE_SIZE ? (
          <div className="pagination">
            <span className="pagination-info">
              Стр. {safePage} из {totalPages}
            </span>
            <div className="pagination-btns">
              <button
                type="button"
                className="icon-btn"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                aria-label="Предыдущая страница"
              >
                <ChevronLeft size={16} />
              </button>
              <button
                type="button"
                className="icon-btn"
                disabled={safePage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                aria-label="Следующая страница"
              >
                <ChevronRight size={16} />
              </button>
            </div>
          </div>
        ) : null}
      </Card>

      <div className="page-note">
        <CalendarDays size={14} />
        <div>
          Допуски как в скрипте нарушений графика: опоздание на смену &gt;{' '}
          {thresholds.lateStartMin ?? 5} мин, ранний уход &gt; {thresholds.earlyEndMin ?? 5} мин,
          пауза &gt; {thresholds.pauseMin ?? 11} мин, обед &gt; {thresholds.lunchMin ?? 61} мин.
          Отклонения больше {thresholds.checkDeviationMin ?? 50} мин помечаются «Проверить
          рабочее время». Источник: Saby,{' '}
          <code>Местоположение.GetPersonDetailedActivityOnline</code>.
        </div>
      </div>
    </div>
  );
}
