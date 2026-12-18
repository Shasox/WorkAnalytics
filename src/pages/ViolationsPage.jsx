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
  Building2,
  CalendarOff,
  ChevronLeft,
  ChevronRight,
  Layers,
  Search,
  Users,
  X,
} from 'lucide-react';
import { CATEGORY_KEYS, CATEGORY_META } from '../lib/constants';
import { useViolationSummary } from '../lib/analytics';
import { fmtDate, fmtNum, fmtRange, initials } from '../lib/format';
import {
  Card,
  CardHeader,
  CategoryBadge,
  ChartLegend,
  ChartTooltip,
  EmptyState,
  PageHeader,
  ProgressBar,
  StatCard,
} from '../components/ui';

const PAGE_SIZE = 12;
const TYPE_COLORS = ['#7c8cff', '#34d399', '#fbbf24', '#60a5fa', '#fb7185', '#a78bfa', '#f97316', '#22d3ee'];

export default function ViolationsPage({
  dataset,
  initialCategory = 'all',
  initialPeriod = null,
  onFilterChange,
}) {
  const periods = dataset.violations.periods || [];
  const [periodKey, setPeriodKey] = useState(
    initialPeriod && periods.some((p) => p.key === initialPeriod) ? initialPeriod : '',
  );
  const [category, setCategory] = useState(
    initialCategory === 'all' || CATEGORY_KEYS.includes(initialCategory) ? initialCategory : 'all',
  );
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);

  // Hash — источник истины для фильтров: переход по виджету, «назад/вперёд», пункт меню
  useEffect(() => {
    const validPeriod =
      initialPeriod && periods.some((p) => p.key === initialPeriod) ? initialPeriod : '';
    setPeriodKey(validPeriod);
    if (initialCategory === 'all' || CATEGORY_KEYS.includes(initialCategory)) {
      setCategory(initialCategory);
    } else {
      setCategory('all');
    }
    setPage(1);
  }, [initialCategory, initialPeriod, periods]);

  const period =
    periods.find((p) => p.key === periodKey) || periods.at(-1) || null;
  const summary = useViolationSummary(period);
  const isAll = category === 'all';
  const activeMeta = isAll ? null : CATEGORY_META[category];

  const categoryEvents = useMemo(() => {
    if (!period) return [];
    return isAll ? period.events : period.events.filter((e) => e.category === category);
  }, [period, category, isAll]);

  const topEmployees = useMemo(() => {
    const map = new Map();
    for (const e of categoryEvents) {
      map.set(e.name, (map.get(e.name) || 0) + 1);
    }
    return [...map.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);
  }, [categoryEvents]);

  const byDay = useMemo(() => {
    const map = new Map();
    for (const e of categoryEvents) {
      if (!e.start) continue;
      map.set(e.start, (map.get(e.start) || 0) + 1);
    }
    return [...map.entries()]
      .map(([date, count]) => ({ date, count }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }, [categoryEvents]);

  const byType = useMemo(() => {
    const map = new Map();
    for (const e of categoryEvents) {
      map.set(e.type, (map.get(e.type) || 0) + 1);
    }
    return [...map.entries()]
      .map(([type, count]) => ({ type, count }))
      .sort((a, b) => b.count - a.count);
  }, [categoryEvents]);

  const deptData = useMemo(() => {
    if (!isAll) {
      const map = new Map();
      for (const e of categoryEvents) {
        const name = e.dept || 'Без подразделения';
        map.set(name, (map.get(name) || 0) + 1);
      }
      return [...map.entries()]
        .map(([name, count]) => ({
          name,
          label: name.replace('Группа ', ''),
          count,
        }))
        .sort((a, b) => b.count - a.count);
    }
    return [...(summary?.departments || [])].sort((a, b) => b.events - a.events);
  }, [isAll, categoryEvents, summary]);

  const metrics = useMemo(() => {
    const unique = new Set(categoryEvents.map((e) => e.name));
    const deptSet = new Set(categoryEvents.map((e) => e.dept).filter(Boolean));
    const total = categoryEvents.length;
    return {
      total,
      uniqueEmployees: unique.size,
      deptCount: isAll ? (summary?.deptCount || 0) : deptSet.size,
      avg: unique.size ? total / unique.size : 0,
    };
  }, [categoryEvents, isAll, summary]);

  const filteredEvents = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? categoryEvents.filter((e) =>
          [e.name, e.type, e.comment, e.start, e.dept].some((v) =>
            String(v || '').toLowerCase().includes(q),
          ),
        )
      : categoryEvents;
    return [...list].sort((a, b) => String(b.start || '').localeCompare(String(a.start || '')));
  }, [categoryEvents, query]);

  if (!period || !summary) {
    return (
      <div className="page">
        <PageHeader eyebrow="События" title="Отсутствия" />
        <Card>
          <EmptyState title="Нет данных" text="Отчёты report_*.json не найдены." />
        </Card>
      </div>
    );
  }

  const totalPages = Math.max(1, Math.ceil(filteredEvents.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = filteredEvents.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
  const from = filteredEvents.length ? (safePage - 1) * PAGE_SIZE + 1 : 0;
  const to = Math.min(safePage * PAGE_SIZE, filteredEvents.length);

  const maxEmp = topEmployees[0]?.count || 1;
  const maxType = byType[0]?.count || 1;
  const barColor = isAll ? '#7c8cff' : activeMeta.color;

  const notifyFilter = (nextCategory, nextPeriod) => {
    onFilterChange?.(nextCategory, nextPeriod || period.key);
  };
  const setPeriodSafe = (value) => {
    setPeriodKey(value);
    setPage(1);
    notifyFilter(category, value);
  };
  const setCategorySafe = (value) => {
    setCategory(value);
    setQuery('');
    setPage(1);
    notifyFilter(value, period.key);
  };
  const setQuerySafe = (value) => {
    setQuery(value);
    setPage(1);
  };

  const subtitle = isAll
    ? `Детализация по сотрудникам, типам и подразделениям · ${period.label}`
    : `Только категория «${activeMeta.label}» · ${period.label}`;

  return (
    <div className="page">
      <PageHeader
        eyebrow="Отпуска, больничные, отгулы и простой"
        title={isAll ? 'Отсутствия' : `Отсутствия · ${activeMeta.label}`}
        subtitle={subtitle}
        actions={
          <label className="select-wrap">
            <span className="select-label">Период</span>
            <select
              className="select"
              value={period.key}
              onChange={(e) => setPeriodSafe(e.target.value)}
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

      <Card className="filter-card">
        <div className="filter-bar">
          <div className="filter-tabs filter-tabs-inline">
            <button
              type="button"
              className={`filter-tab ${isAll ? 'is-active' : ''}`}
              onClick={() => setCategorySafe('all')}
            >
              Все <span>{fmtNum(period.totalEvents)}</span>
            </button>
            {CATEGORY_KEYS.map((key) => (
              <button
                key={key}
                type="button"
                className={`filter-tab ${category === key ? 'is-active' : ''}`}
                onClick={() => setCategorySafe(key)}
              >
                <span
                  className="filter-tab-dot"
                  style={{ background: CATEGORY_META[key].color }}
                />
                {CATEGORY_META[key].label}
                <span>{fmtNum(summary.byCategory[key])}</span>
              </button>
            ))}
          </div>
          {!isAll ? (
            <button type="button" className="link-btn" onClick={() => setCategorySafe('all')}>
              <X size={13} /> Сбросить фильтр
            </button>
          ) : (
            <span className="filter-hint">Нажмите на категорию, чтобы отфильтровать сводку</span>
          )}
        </div>
      </Card>

      <div className="stats-grid stats-grid-4">
        <StatCard
          label={isAll ? 'Всего событий' : `${activeMeta.label} за период`}
          value={fmtNum(metrics.total)}
          icon={CalendarOff}
          color={barColor}
          hint={period.label}
        />
        <StatCard
          label="Сотрудников затронуто"
          value={fmtNum(metrics.uniqueEmployees)}
          icon={Users}
          color="#34d399"
          hint={`${metrics.uniqueEmployees ? (metrics.total / metrics.uniqueEmployees).toFixed(1) : '0'} событий на сотрудника`}
        />
        <StatCard
          label="Подразделений"
          value={fmtNum(metrics.deptCount)}
          icon={Building2}
          color="#60a5fa"
          hint={isAll ? 'в отчёте' : 'в выборке'}
        />
        <StatCard
          label="В среднем на сотрудника"
          value={metrics.uniqueEmployees ? metrics.avg.toFixed(1) : '0'}
          icon={Layers}
          color="#fbbf24"
          hint={`${fmtNum(byType.length)} типов событий`}
        />
      </div>

      <div className="grid grid-2">
        <Card>
          <CardHeader
            title={isAll ? 'По подразделениям' : `${activeMeta.label}: по подразделениям`}
            subtitle={
              isAll
                ? 'Структура событий за период'
                : `Только категория «${activeMeta.label}» · ${period.label}`
            }
          />
          {deptData.length === 0 ? (
            <EmptyState title="Нет событий" text="В выбранной категории за период событий нет." />
          ) : (
            <>
              <div className="chart-box" style={{ height: 310 }}>
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={deptData}
                    layout="vertical"
                    margin={{ top: 4, right: 16, bottom: 0, left: 4 }}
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
                      width={138}
                      tick={{ fill: '#c7d0e6', fontSize: 11.5 }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      cursor={{ fill: 'rgba(124,140,255,0.07)' }}
                      content={<ChartTooltip />}
                    />
                    {isAll ? (
                      <>
                        <Bar isAnimationActive={false} dataKey="vacation" stackId="e" name="Отпуска" fill={CATEGORY_META.vacation.color} radius={[4, 0, 0, 4]} />
                        <Bar isAnimationActive={false} dataKey="sick_leave" stackId="e" name="Больничные" fill={CATEGORY_META.sick_leave.color} />
                        <Bar isAnimationActive={false} dataKey="timeoff" stackId="e" name="Отгулы" fill={CATEGORY_META.timeoff.color} />
                        <Bar isAnimationActive={false} dataKey="downtime" stackId="e" name="Простой" fill={CATEGORY_META.downtime.color} radius={[0, 4, 4, 0]} />
                      </>
                    ) : (
                      <Bar
                        isAnimationActive={false}
                        dataKey="count"
                        name={activeMeta.label}
                        fill={activeMeta.color}
                        radius={[0, 5, 5, 0]}
                        maxBarSize={22}
                      />
                    )}
                  </BarChart>
                </ResponsiveContainer>
              </div>
              <ChartLegend
                items={
                  isAll
                    ? CATEGORY_KEYS.map((key) => ({
                        label: CATEGORY_META[key].label,
                        color: CATEGORY_META[key].color,
                      }))
                    : [{ label: activeMeta.label, color: activeMeta.color }]
                }
              />
            </>
          )}
        </Card>

        <Card>
          <CardHeader
            title="События по дням"
            subtitle={
              isAll
                ? 'Дата начала события'
                : `Дата начала · ${activeMeta.label.toLowerCase()}`
            }
          />
          {byDay.length === 0 ? (
            <EmptyState title="Нет событий" />
          ) : (
            <div className="chart-box" style={{ height: 310 }}>
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={byDay} margin={{ top: 8, right: 8, bottom: 0, left: -16 }}>
                  <CartesianGrid vertical={false} stroke="rgba(148,163,184,0.12)" />
                  <XAxis
                    dataKey="date"
                    tickFormatter={(d) => String(d).slice(8, 10)}
                    tick={{ fill: '#8b98b8', fontSize: 12 }}
                    axisLine={false}
                    tickLine={false}
                    interval="preserveStartEnd"
                    minTickGap={12}
                  />
                  <YAxis
                    allowDecimals={false}
                    tick={{ fill: '#8b98b8', fontSize: 12 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: 'rgba(124,140,255,0.07)' }}
                    content={(props) => (
                      <ChartTooltip {...props} title={props.label ? fmtDate(props.label) : ''} />
                    )}
                  />
                  <Bar
                    isAnimationActive={false}
                    dataKey="count"
                    name="Событий"
                    fill={barColor}
                    radius={[5, 5, 0, 0]}
                    maxBarSize={26}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </Card>
      </div>

      <div className="grid grid-2">
        <Card>
          <CardHeader
            title="Топ сотрудников"
            subtitle={isAll ? 'Все категории' : `Категория: ${activeMeta.label.toLowerCase()}`}
          />
          {topEmployees.length === 0 ? (
            <EmptyState title="Нет сотрудников" />
          ) : (
            <div className="chart-box" style={{ height: 300 }}>
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={topEmployees}
                  layout="vertical"
                  margin={{ top: 4, right: 24, bottom: 0, left: 4 }}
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
                    dataKey="name"
                    width={152}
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
                    name="Событий"
                    fill={barColor}
                    radius={[0, 5, 5, 0]}
                    maxBarSize={22}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </Card>

        <Card>
          <CardHeader
            title="Типы событий"
            subtitle={isAll ? 'Детализация по всем событиям' : `Типы внутри «${activeMeta.label}»`}
          />
          {byType.length === 0 ? (
            <EmptyState title="Нет событий" />
          ) : (
            <div className="type-list">
              {byType.slice(0, 9).map((item, i) => (
                <div className="type-row" key={item.type}>
                  <div className="type-row-head">
                    <span className="type-name">{item.type}</span>
                    <span className="type-count">{item.count}</span>
                  </div>
                  <ProgressBar
                    value={(item.count / maxType) * 100}
                    color={TYPE_COLORS[i % TYPE_COLORS.length]}
                    height={6}
                  />
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      <Card className="table-card">
        <CardHeader
          title="Список событий"
          subtitle={`Показано ${from}–${to} из ${fmtNum(filteredEvents.length)}${
            isAll ? '' : ` · ${activeMeta.label}`
          }`}
          actions={
            <div className="search-box">
              <Search size={15} />
              <input
                type="search"
                placeholder="Поиск по сотруднику, типу, подразделению…"
                value={query}
                onChange={(e) => setQuerySafe(e.target.value)}
              />
            </div>
          }
        />

        {pageItems.length === 0 ? (
          <EmptyState
            title="Ничего не найдено"
            text="Попробуйте изменить категорию или поисковый запрос."
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Сотрудник</th>
                  <th>Тип события</th>
                  <th>Категория</th>
                  <th>Подразделение</th>
                  <th>Даты</th>
                  <th className="num">Дней</th>
                  <th>Комментарий</th>
                </tr>
              </thead>
              <tbody>
                {pageItems.map((e) => (
                  <tr key={e.id}>
                    <td>
                      <div className="person-cell">
                        <span className="avatar avatar-sm">{initials(e.name)}</span>
                        <span className="person-name">{e.name}</span>
                      </div>
                    </td>
                    <td>{e.type}</td>
                    <td>
                      <CategoryBadge meta={CATEGORY_META[e.category]} />
                    </td>
                    <td className="muted">{e.dept || '—'}</td>
                    <td className="nowrap">{fmtRange(e.start, e.end)}</td>
                    <td className="num">{e.days > 0 ? e.days : '—'}</td>
                    <td className="comment-cell" title={e.comment}>
                      {e.comment || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {filteredEvents.length > PAGE_SIZE ? (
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
    </div>
  );
}
