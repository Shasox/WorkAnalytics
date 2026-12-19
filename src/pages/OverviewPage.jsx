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
import {
  fmtDateTime, fmtDayLabel, fmtNum, fmtRange, initials, pct,
} from '../lib/format';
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
  fg: '#2dd4bf',
  csat: '#f472b6',
  remaining: 'rgba(148, 163, 184, 0.16)',
};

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

  // МПСП: показываем зафиксированные снимки закрытых дней (по умолчанию —
  // последний закрытый день). Снимок сохраняется в data/history/mpsp и не
  // пересчитывается при последующих обновлениях датасета.
  const mpspDays = useMemo(
    () => Object.keys(dataset.mpsp?.days || {}).sort().reverse(),
    [dataset.mpsp],
  );
  const [mpspDay, setMpspDay] = useState(null);
  const [mpspGroup, setMpspGroup] = useState('');
  const [mpspDetailAll, setMpspDetailAll] = useState(false);
  const activeMpspDay = mpspDay && dataset.mpsp?.days?.[mpspDay]
    ? mpspDay
    : (dataset.mpsp?.latestDay || mpspDays[0] || null);
  const mpspSnap = activeMpspDay ? dataset.mpsp?.days?.[activeMpspDay] || null : null;
  const mpspGroups = useMemo(
    () => Object.keys(mpspSnap?.groups || {}).sort((a, b) => a.localeCompare(b, 'ru')),
    [mpspSnap],
  );
  const activeMpspGroup = mpspGroup && mpspSnap?.groups?.[mpspGroup] ? mpspGroup : '';
  const mpspScope = activeMpspGroup ? (mpspSnap?.groups?.[activeMpspGroup] || null) : mpspSnap;
  const mpspScopeLabel = activeMpspGroup || '1л ЭДО';
  const mpspIndicators = mpspScope?.indicators || [];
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

  // Детализация МПСП по сотрудникам: чьи FG/CSAT ниже целей и на сколько
  // п.п. они снизили вклад KPI относительно целевых 100% по этим показателям.
  const mpspKpiMeta = mpspScope?.kpi || mpspSnap?.kpi || null;
  const mpspFgThreshold = Number(mpspKpiMeta?.stats?.fg?.threshold ?? 90);
  const mpspCsatThreshold = Number(mpspKpiMeta?.stats?.csat?.threshold ?? 4.5);
  const mpspFgInd = mpspIndicators.find((ind) => ind.key === 'fg') || null;
  const mpspCsatInd = mpspIndicators.find((ind) => ind.key === 'csat') || null;
  const mpspFgWeight = Number(mpspFgInd?.weight) || 0;
  const mpspCsatWeight = Number(mpspCsatInd?.weight) || 0;
  const mpspFgCount = Number(mpspFgInd?.count) || 0;
  const mpspCsatCount = Number(mpspCsatInd?.count) || 0;
  const mpspKpiEmployees = Array.isArray(mpspKpiMeta?.employees) ? mpspKpiMeta.employees : [];
  const mpspDetailRows = mpspKpiEmployees.map((emp) => {
    const fg = emp.fg != null && Number.isFinite(Number(emp.fg)) ? Number(emp.fg) : null;
    const csat = emp.csat != null && Number.isFinite(Number(emp.csat)) ? Number(emp.csat) : null;
    const fgMet = fg == null ? null : fg > mpspFgThreshold;
    const csatMet = csat == null ? null : csat > mpspCsatThreshold;
    const fgEarned = fgMet && mpspFgCount > 0 ? mpspFgWeight / mpspFgCount : 0;
    const fgPotential = fg != null && mpspFgCount > 0 ? mpspFgWeight / mpspFgCount : 0;
    const csatEarned = csatMet && mpspCsatCount > 0 ? mpspCsatWeight / mpspCsatCount : 0;
    const csatPotential = csat != null && mpspCsatCount > 0 ? mpspCsatWeight / mpspCsatCount : 0;
    const earned = fgEarned + csatEarned;
    const loss = Math.max(0, (fgPotential - fgEarned) + (csatPotential - csatEarned));
    return {
      id: emp.id,
      name: emp.name,
      fg,
      csat,
      fgMet,
      csatMet,
      earned,
      loss,
      hasScores: fg != null || csat != null,
    };
  }).sort((a, b) => (
    b.loss - a.loss
    || b.earned - a.earned
    || String(a.name).localeCompare(String(b.name), 'ru')
  ));
  const mpspNegativeRows = mpspDetailRows.filter((row) => row.loss > 0.0005);
  const mpspTotalLoss = mpspNegativeRows.reduce((sum, row) => sum + row.loss, 0);
  const mpspDetailVisible = mpspDetailAll ? mpspDetailRows : mpspNegativeRows;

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

      <Card className="mpsp-card">
        <CardHeader
          title="МПСП"
          subtitle={
            mpspSnap
              ? `Мульти-показательная система поддержки · ${mpspScopeLabel} · закрытый день ${fmtDayLabel(mpspSnap.day)}`
              : 'Мульти-показательная система поддержки · расчёт по данным закрытого дня'
          }
          actions={
            mpspSnap ? (
              <div className="mpsp-controls">
                {mpspGroups.length > 0 ? (
                  <label className="select-wrap select-wrap-compact mpsp-group-select">
                    <span className="select-label">Группа</span>
                    <select
                      className="select"
                      value={activeMpspGroup}
                      onChange={(e) => {
                        setMpspGroup(e.target.value);
                        setMpspDetailAll(false);
                      }}
                      aria-label="Группа для расчёта МПСП"
                    >
                      <option value="">1л ЭДО</option>
                      {mpspGroups.map((group) => (
                        <option key={group} value={group}>{group}</option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {mpspDays.length > 1 ? (
                  <label className="select-wrap select-wrap-compact mpsp-day-select">
                    <span className="select-label">Закрытый день</span>
                    <select
                      className="select"
                      value={activeMpspDay}
                      onChange={(e) => setMpspDay(e.target.value)}
                      aria-label="Закрытый день для расчёта МПСП"
                    >
                      {mpspDays.map((day) => (
                        <option key={day} value={day}>
                          {fmtDayLabel(day)}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <span className="mpsp-fixed-pill">
                    Закрытый день · {fmtDayLabel(mpspSnap.day)}
                  </span>
                )}
              </div>
            ) : null
          }
        />
        {!mpspSnap ? (
          <EmptyState
            title="Нет зафиксированного расчёта МПСП"
            text="МПСП фиксируется после закрытия дня, когда в данных есть тайминги чатов и KPI-снимок FG/CSAT из Saby. Проверьте синхронизацию KPI или повторите сбор данных."
          />
        ) : !mpspScope || mpspScope.hasData === false ? (
          <EmptyState
            title="Нет данных по выбранной группе"
            text={`За закрытый день ${fmtDayLabel(mpspSnap.day)} в таймингах чатов и KPI-схеме нет сотрудников группы «${mpspScopeLabel}». Выберите другую группу или закрытый день.`}
          />
        ) : (
          <>
            <div className="mpsp-layout">
              <div className="mpsp-chart-panel">
              <div className="mpsp-chart-wrap">
                <ResponsiveContainer width="100%" height={270}>
                  <PieChart>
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
                          valueFormatter={(value) => `${fmtScore(value)} п.п.`}
                        />
                      )}
                    />
                  </PieChart>
                </ResponsiveContainer>
                <div className="mpsp-center" aria-label={`Итог МПСП ${fmtScore(mpspScope.total)} процентов`}>
                  <div className="mpsp-total">{fmtScore(mpspScope.total)}%</div>
                  <div className="mpsp-total-cap">итог МПСП</div>
                  <div className="mpsp-total-sub">{fmtScore(mpspEarnedExact)} из 100 п.п.</div>
                </div>
              </div>

              <div className="mpsp-meta">
                <div className="mpsp-meta-row">
                  <span>Зафиксировано</span>
                  <b>{fmtDateTime(mpspSnap.fixedAt)}</b>
                </div>
                <div className="mpsp-meta-row">
                  <span>Чаты закрытого дня</span>
                  <b>{fmtDayLabel(mpspSnap.day)}</b>
                </div>
                <div className="mpsp-meta-row">
                  <span>FG и CSAT</span>
                  <b>
                    {mpspKpiMeta
                      ? `KPI-схема ${mpspKpiMeta.schemeId || 4893}${mpspKpiMeta.rootGroup ? ` · ${mpspKpiMeta.rootGroup}` : ''}${mpspKpiMeta.period ? ` · ${fmtRange(mpspKpiMeta.period.dateStart, mpspKpiMeta.period.dateEnd)}` : ''}`
                      : 'нет данных KPI'}
                  </b>
                </div>
              </div>

              {mpspKpiMeta?.sourceUrl || dataset.mpsp?.sourceUrl ? (
                <a
                  className="mpsp-source-link"
                  href={mpspKpiMeta?.sourceUrl || dataset.mpsp.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Открыть KPI-раздел Saby <ArrowRight size={13} />
                </a>
              ) : null}

              <p className="mpsp-note">
                Итог — сумма вкладов по весам: вес показателя × достижение цели.
                Для возобновлённых чатов при превышении 5% вклад снижается
                пропорционально (5% / факт). Доли FG и CSAT считаются от
                сотрудников с заполненной оценкой в KPI-схеме. Снимок закрытого
                дня не пересчитывается при последующих обновлениях данных.
              </p>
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
                      <span className="mpsp-widget-target">цель {ind.targetLabel}</span>
                    </div>
                    <ProgressBar value={achievementPct} color={color} height={5} />
                    <div className="mpsp-widget-foot">
                      <span className="mpsp-widget-detail">{ind.detailLabel}</span>
                      <span
                        className="mpsp-widget-earned"
                        title={`Вклад в итог: ${fmtScore(ind.earned)} из ${ind.weight} п.п.`}
                      >
                        {fmtScore(ind.earned)} <em>из {ind.weight} п.п.</em>
                      </span>
                    </div>
                  </div>
                );
              })}
              </div>
            </div>

            <div className="mpsp-detail" aria-label="Детализация МПСП по сотрудникам">
              <div className="mpsp-detail-head">
                <div className="mpsp-detail-title-wrap">
                  <h4 className="mpsp-detail-title">Детализация: сотрудники, повлиявшие на МПСП</h4>
                  <p className="mpsp-detail-sub">
                    {mpspDetailRows.length
                      ? `FG и CSAT ниже целей снизили итог на ${fmtScore(mpspTotalLoss)} п.п. · ${mpspScopeLabel} · сначала сотрудники со снижением`
                      : `FG и CSAT · ${mpspScopeLabel}`}
                  </p>
                </div>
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
              </div>

              {!mpspDetailRows.length ? (
                <div className="mpsp-detail-empty">
                  {mpspKpiMeta?.employees?.length === 0
                    ? `В KPI-схеме ${mpspKpiMeta?.schemeId || 4893} нет сотрудников группы «${mpspScopeLabel}» — оценки FG и CSAT не влияют на итог, детализация недоступна.`
                    : 'Нет данных KPI для детализации по сотрудникам.'}
                </div>
              ) : mpspDetailVisible.length === 0 ? (
                <div className="mpsp-detail-empty">
                  Сотрудников, чьи FG или CSAT снизили итог, нет — все заполненные оценки выше целей.
                </div>
              ) : (
                <div className="mpsp-detail-list">
                  {mpspDetailVisible.map((row) => {
                    const failed = row.loss > 0.0005;
                    const neutral = !row.hasScores;
                    const rowClass = failed ? 'is-bad' : neutral ? 'is-empty' : 'is-good';
                    const impactTitle = failed
                      ? `Недобор к цели: −${fmtScore(row.loss)} п.п. · FG: ${fmtMpspKpiValue(row.fg)} (${row.fgMet === null ? 'нет оценки' : row.fgMet ? 'цель достигнута' : 'ниже цели'}) · CSAT: ${fmtMpspKpiValue(row.csat)} (${row.csatMet === null ? 'нет оценки' : row.csatMet ? 'цель достигнута' : 'ниже цели'})`
                      : `Вклад в итог: +${fmtScore(row.earned)} п.п.`;
                    return (
                      <div
                        className={`mpsp-detail-row ${rowClass}`}
                        key={row.id || row.name}
                      >
                        <span className="mpsp-detail-name" title={row.name}>{row.name}</span>
                        <span className="mpsp-detail-scores">
                          <span
                            className={`mpsp-detail-score ${row.fgMet === null ? 'is-empty' : row.fgMet ? 'is-good' : 'is-bad'}`}
                            title={`FG: ${fmtMpspKpiValue(row.fg)} · цель > ${fmtMpspKpiValue(mpspFgThreshold)}`}
                          >
                            FG <b>{fmtMpspKpiValue(row.fg)}</b>
                          </span>
                          <span
                            className={`mpsp-detail-score ${row.csatMet === null ? 'is-empty' : row.csatMet ? 'is-good' : 'is-bad'}`}
                            title={`CSAT: ${fmtMpspKpiValue(row.csat)} · цель > ${fmtMpspKpiValue(mpspCsatThreshold)}`}
                          >
                            CSAT <b>{fmtMpspKpiValue(row.csat)}</b>
                          </span>
                        </span>
                        <span
                          className={`mpsp-detail-impact ${failed ? 'is-bad' : neutral ? 'is-empty' : 'is-good'}`}
                          title={impactTitle}
                        >
                          {failed ? `−${fmtScore(row.loss)} п.п.` : neutral ? '—' : `+${fmtScore(row.earned)} п.п.`}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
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
