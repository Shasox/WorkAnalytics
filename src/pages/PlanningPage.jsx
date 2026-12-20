import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Clock,
  Coffee,
  Info,
  TrendingUp,
  UserX,
  Users,
} from 'lucide-react';
import {
  Badge,
  Card,
  EmptyState,
  PageHeader,
  StatCard,
} from '../components/ui';
import { fmtNum } from '../lib/format';
import { getOverviewLineByChatKey } from '../lib/overviewScope';
import {
  buildEmployeeProfiles,
  categoryLabelOf,
  computePlanningModel,
  dayLong,
  dayShort,
  fmtHM,
  fmtMinutesHuman,
  fmtShiftRange,
  lineMetaList,
  round1,
  TARGET_ITERATION_MIN,
  TARGET_SOLUTION_MIN,
  weekdayShort,
} from '../lib/planning';

const UTILIZATION_OPTIONS = [
  { value: 0.8, label: '80% — больше резерва' },
  { value: 0.85, label: '85% — рекомендуется' },
  { value: 0.9, label: '90% — плотная загрузка' },
];

const STATUS_TONES = {
  ok: 'green',
  risk: 'amber',
  deficit: 'red',
  free: 'blue',
  idle: 'neutral',
};

function fmtNum1(n) {
  const v = round1(n);
  return Number.isInteger(v) ? fmtNum(v) : v.toFixed(1).replace('.', ',');
}

function StatusBadge({ row }) {
  return <Badge tone={STATUS_TONES[row.status] || 'neutral'} dot>{row.statusLabel}</Badge>;
}

function HourlyTable({ model }) {
  const rows = model.activeHours.length ? model.activeHours : model.hourly;
  return (
    <div className="table-wrap planning-table-wrap">
      <table className="data-table planning-table">
        <thead>
          <tr>
            <th>Час</th>
            <th className="num">Спрос, чатов/ч</th>
            <th className="num">Нужно чел. (мин / с резервом)</th>
            <th className="num">На смене (факт / план)</th>
            <th className="num">Ёмкость, чатов/ч</th>
            <th className="num">Загрузка</th>
            <th className="num">Резерв к цели</th>
            <th>Статус</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const utilPct = row.utilization == null
              ? '∞'
              : `${Math.round(row.utilization * 100)}%`;
            const gapText = row.demandRaw > 1e-9
              ? (row.gapPeople > 0
                ? `не хватает ${row.gapPeople} чел.`
                : row.gapPeople < 0
                  ? `резерв ${Math.abs(row.gapPeople)} чел.`
                  : 'по расчёту')
              : '—';
            const capGapText = row.demandRaw > 1e-9
              ? `${row.capacityGapChats >= 0 ? '+' : ''}${fmtNum1(row.capacityGapChats)} чатов/ч`
              : '—';
            return (
              <tr key={row.hour} className={`planning-hour-row is-${row.status}`}>
                <td className="nowrap">
                  <b>{String(row.hour).padStart(2, '0')}:00</b>
                  <span className="planning-hour-end">–{String((row.hour + 1) % 24).padStart(2, '0')}:00</span>
                </td>
                <td className="num">
                  {row.demandRaw > 1e-9 ? <b>{fmtNum1(row.demand)}</b> : <span className="muted">0</span>}
                </td>
                <td className="num nowrap">
                  {row.demandRaw > 1e-9
                    ? <><b>{row.requiredTarget}</b><span className="planning-cell-sub">мин. {row.requiredMin}</span></>
                    : '—'}
                </td>
                <td className="num nowrap">
                  {row.scheduledBySchedule || row.scheduledPeople
                    ? (
                      <>
                        <b>{row.scheduledPeople}</b>
                        <span className="planning-cell-sub">
                          план {row.scheduledBySchedule}{row.absentPeople ? ` · отсутств. ${row.absentPeople}` : ''}
                        </span>
                      </>
                    )
                    : '—'}
                </td>
                <td className="num">
                  {row.capacityChats > 0 ? fmtNum1(row.capacityChats) : '0'}
                </td>
                <td className="num">
                  {row.demandRaw > 1e-9
                    ? <span className={`planning-util ${row.status === 'deficit' ? 'is-bad' : row.status === 'risk' ? 'is-warn' : row.status === 'ok' ? 'is-good' : ''}`}>{utilPct}</span>
                    : '—'}
                </td>
                <td className="num nowrap" title={capGapText}>
                  {row.demandRaw > 1e-9 ? gapText : '—'}
                </td>
                <td><StatusBadge row={row} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function EmployeesPlanTable({ model }) {
  const rows = model.employeeRows || [];
  if (!rows.length) {
    return <EmptyState title="Нет сотрудников в графике" text="На выбранную дату в графике нет сотрудников выбранной линии." />;
  }
  return (
    <div className="table-wrap planning-employees-wrap">
      <table className="data-table planning-table planning-employees-table">
        <thead>
          <tr>
            <th>Сотрудник</th>
            <th>Категория / норма</th>
            <th>Смена</th>
            <th>Обед</th>
            <th className="num">Перерывы 10 мин</th>
            <th className="num">Ёмкость за день</th>
            <th>Статус</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const category = row.categoryInfo;
            return (
              <tr key={`${row.name}-${row.sourceDate}`} className={row.isAbsent ? 'is-absent-row' : undefined}>
                <td>
                  <div className="planning-person">
                    <b>{row.name}</b>
                    <span>{row.group}{row.position ? ` · ${row.position}` : ''}</span>
                  </div>
                </td>
                <td>
                  <div className="planning-category-cell">
                    <span className={`planning-cat-pill is-${category?.group || 'unknown'}`}>
                      {category?.assumed ? '—' : category?.group}
                    </span>
                    <span className="planning-cat-rate">{category?.rateLabel || '—'}</span>
                  </div>
                </td>
                <td className="nowrap">
                  {row.shiftLabel}
                  {row.scheduleName ? <div className="planning-cell-sub">{row.scheduleName}</div> : null}
                </td>
                <td className="nowrap">{row.lunchLabel}</td>
                <td className="num">
                  {row.breakHours ? <><b>{row.breakHours} ч</b><span className="planning-cell-sub">×10 мин</span></> : '—'}
                </td>
                <td className="num nowrap">
                  {row.isAbsent
                    ? '—'
                    : <><b>{fmtNum1(row.capacityChats)}</b><span className="planning-cell-sub">{row.availableLabel}</span></>}
                </td>
                <td>
                  {row.isAbsent ? (
                    <div className="planning-absence-cell">
                      <Badge tone="rose" dot>Отсутствует</Badge>
                      {row.absences?.[0] ? (
                        <span>{row.absences[0].type || row.absences[0].categoryLabel} · {dayShort(row.absences[0].start)}–{dayShort(row.absences[0].end)}</span>
                      ) : null}
                    </div>
                  ) : (
                    <Badge tone="green" dot>В графике</Badge>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ForecastPanel({ model }) {
  const totalWeight = model.demand.parts.reduce((sum, p) => sum + p.weight, 0) || 1;
  return (
    <Card className="planning-card">
      <div className="planning-card-head">
        <div>
          <h3 className="card-title">Прогноз спроса и нормы</h3>
          <p className="card-subtitle">
            Дата {dayLong(model.date)} · линия «{model.lineName}» · целевая загрузка {Math.round(model.utilizationTarget * 100)}%
          </p>
        </div>
        <Badge tone={model.demand.fallback ? 'amber' : 'green'} dot>
          {model.demand.fallback ? 'Резервный расчёт' : 'По истории'}
        </Badge>
      </div>
      {model.demand.fallback ? (
        <div className="planning-note is-warning">
          <Info size={14} />
          История чатов за прошлые дни/месяцы пока не загружена, поэтому спрос по часам взят из доступного дня
          {model.demand.fallbackDay ? ` (${dayShort(model.demand.fallbackDay)})` : ''}. Когда появятся исторические
          данные, веса предыдущего дня, прошлых недель и месяцев подключатся автоматически.
        </div>
      ) : null}
      <div className="planning-basis-list">
        {model.demand.parts.map((part) => (
          <div className="planning-basis-item" key={part.key}>
            <span className="planning-basis-label">{part.label}</span>
            <span className="planning-basis-dates">
              {part.days.slice(0, 5).map((d) => `${weekdayShort(d)} ${dayShort(d)}`).join(', ')}
              {part.days.length > 5 ? ` +${part.days.length - 5}` : ''}
            </span>
            <span className="planning-basis-weight">{Math.round((part.weight / totalWeight) * 100)}%</span>
          </div>
        ))}
      </div>
      <div className="planning-mini-facts">
        <div>
          <span>Чатовых сотрудников линии</span>
          <b>{fmtNum(model.summary.eligibleEmployees)}</b>
        </div>
        <div>
          <span>Средняя норма по линии</span>
          <b>{fmtNum1(model.lineAvgRate)} чата/ч</b>
        </div>
        <div>
          <span>В графике на дату</span>
          <b>{fmtNum(model.summary.scheduledEmployees)} чел.</b>
        </div>
        <div>
          <span>Отсутствуют по регистру</span>
          <b>{fmtNum(model.summary.absentLineEmployees)} чел.</b>
        </div>
        <div>
          <span>Дней истории чатов</span>
          <b>{fmtNum(model.demand.availableDays.length)}</b>
        </div>
      </div>
    </Card>
  );
}

function CategoryPanel({ model }) {
  return (
    <Card className="planning-card">
      <div className="planning-card-head">
        <div>
          <h3 className="card-title">Нормы по категориям</h3>
          <p className="card-subtitle">Производительность закрытия чатов и ёмкость на дату</p>
        </div>
      </div>
      <div className="table-wrap">
        <table className="data-table planning-table planning-compact-table">
          <thead>
            <tr>
              <th>Категория</th>
              <th className="num">Норма</th>
              <th className="num">Чатовых сотр.</th>
              <th className="num">В графике</th>
              <th className="num">Отсутствуют</th>
              <th className="num">Ёмкость за день</th>
            </tr>
          </thead>
          <tbody>
            {model.categorySummary.map((cat) => (
              <tr key={cat.group}>
                <td><b>{cat.label}</b></td>
                <td className="num">{fmtNum1(cat.rate)} чата/ч</td>
                <td className="num">{fmtNum(cat.chatEmployees)}</td>
                <td className="num">{fmtNum(cat.scheduledToday)}</td>
                <td className="num">{cat.absentToday ? <Badge tone="rose">{fmtNum(cat.absentToday)}</Badge> : '—'}</td>
                <td className="num"><b>{fmtNum1(cat.capacityToday)}</b></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="planning-category-note">
        <span>Норма: 3 / 3+ категории — 3,5 чата/ч · 2 / 2+ — 4 чата/ч · 1 / 1+ — 4,5 чата/ч.</span>
      </div>
    </Card>
  );
}

function AbsencesPanel({ model }) {
  const list = model.absentToday || [];
  return (
    <Card className="planning-card">
      <div className="planning-card-head">
        <div>
          <h3 className="card-title">Отсутствия на дату</h3>
          <p className="card-subtitle">Сотрудники выбранной линии, отсутствующие по данным Saby</p>
        </div>
        <Badge tone={list.length ? 'rose' : 'green'} dot>{fmtNum(list.length)} чел.</Badge>
      </div>
      {list.length === 0 ? (
        <div className="planning-note">
          <CheckCircle2 size={14} />
          Сотрудников выбранной линии с отсутствиями на {dayShort(model.date)} нет.
        </div>
      ) : (
        <div className="planning-absences-list">
          {list.map(({ profile, absences }) => (
            <div className="planning-absence-item" key={profile.name}>
              <div className="planning-absence-person">
                <b>{profile.name}</b>
                <span>{profile.group || profile.dept || '—'}</span>
              </div>
              <div className="planning-absence-details">
                {absences.map((a) => (
                  <div key={`${a.start}-${a.end}-${a.type}`}>
                    <Badge tone={a.category === 'sick_leave' ? 'amber' : a.category === 'vacation' ? 'violet' : 'blue'}>
                      {a.type || a.categoryLabel}
                    </Badge>
                    <span>{dayShort(a.start)}–{dayShort(a.end)}</span>
                    {a.comment ? <span className="planning-absence-comment">{a.comment}</span> : null}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

export default function PlanningPage({ dataset }) {
  const bundle = useMemo(() => buildEmployeeProfiles(dataset), [dataset]);
  const lines = useMemo(() => lineMetaList(dataset), [dataset]);
  const defaultLineKey = dataset?.chats?.line?.folder || dataset?.chats?.line?.key || 'channel,334073';
  const [date, setDate] = useState('');
  const [lineKey, setLineKey] = useState(defaultLineKey);
  const [utilizationTarget, setUtilizationTarget] = useState(0.85);

  const model = useMemo(
    () => computePlanningModel(dataset, {
      date: date || undefined,
      lineKey,
      utilizationTarget,
      bundle,
    }),
    [dataset, date, lineKey, utilizationTarget, bundle],
  );

  const selectedDate = model.available ? model.date : (date || bundle.latestScheduleDate || '');
  const controls = (
    <div className="planning-controls">
      <label className="select-wrap">
        <span className="select-label">Дата планирования</span>
        <select
          className="select"
          value={selectedDate || ''}
          onChange={(e) => setDate(e.target.value)}
          disabled={!bundle.scheduleDays.length}
        >
          {bundle.scheduleDays.map((d) => (
            <option key={d} value={d}>{dayShort(d)} · {weekdayShort(d)}</option>
          ))}
        </select>
      </label>
      <label className="select-wrap">
        <span className="select-label">Линия</span>
        <select
          className="select"
          value={lineKey}
          onChange={(e) => setLineKey(e.target.value)}
        >
          <option value="all">Все чатовые линии</option>
          {lines.map((line) => (
            <option key={line.key} value={line.key}>
              {getOverviewLineByChatKey(line.key)?.label || line.name}
            </option>
          ))}
        </select>
      </label>
      <label className="select-wrap">
        <span className="select-label">Целевая загрузка</span>
        <select
          className="select"
          value={String(utilizationTarget)}
          onChange={(e) => setUtilizationTarget(Number(e.target.value) || 0.85)}
        >
          {UTILIZATION_OPTIONS.map((opt) => (
            <option key={opt.value} value={String(opt.value)}>{opt.label}</option>
          ))}
        </select>
      </label>
    </div>
  );

  if (!dataset?.planning?.scheduleDays?.length) {
    return (
      <div className="page">
        <PageHeader
          eyebrow="Планирование"
          title="Планирование"
          subtitle="Расчёт потребности в сотрудниках по графикам смен и истории чатов"
          actions={controls}
        />
        <Card>
          <EmptyState
            title="Нет данных графиков для планирования"
            text="В истории пока нет файлов data/history/schedule-violations с графиками смен. После синхронизации графиков раздел рассчитает нагрузку по часам."
          />
        </Card>
      </div>
    );
  }

  const summary = model.summary || {};
  const peak = summary.peakHour;
  const demandHoursCount = summary.demandHoursCount || 0;
  const problemHours = (summary.deficitHoursCount || 0) + (summary.riskHoursCount || 0);

  return (
    <div className="page planning-page">
      <PageHeader
        eyebrow="Планирование"
        title="Планирование смен"
        subtitle="Первичный расчёт распределения чатовых сотрудников по графикам смен, категориям и прогнозу спроса"
        actions={controls}
      />

      {!model.available ? (
        <Card>
          <EmptyState title="Нет графика на выбранную дату" text={model.message} />
        </Card>
      ) : (
        <>
          <div className="stats-grid stats-grid-4 planning-stats">
            <StatCard
              label="Прогноз новых чатов за день"
              value={fmtNum1(summary.totalDemand)}
              icon={CalendarClock}
              color="#7c8cff"
              hint={`${dayLong(model.date)} · история: ${model.demand.fallback ? 'резервный день' : 'взвешенный прогноз'}`}
            />
            <StatCard
              label="Пик спроса"
              value={peak ? `${String(peak.hour).padStart(2, '0')}:00` : '—'}
              icon={TrendingUp}
              color="#fbbf24"
              hint={peak
                ? `${fmtNum1(peak.demand)} чатов/ч · нужно ${peak.requiredTarget} чел. (мин. ${peak.requiredMin})`
                : 'спрос не прогнозируется'}
            />
            <StatCard
              label="На смене в пиковый час"
              value={peak ? `${fmtNum(peak.scheduledPeople)} чел.` : '—'}
              icon={Users}
              color="#60a5fa"
              hint={peak
                ? `план ${peak.scheduledBySchedule} · ёмкость ${fmtNum1(peak.capacityChats)} чатов/ч`
                : '—'}
            />
            <StatCard
              label="Часов в цели"
              value={`${fmtNum(summary.okHoursCount)} / ${fmtNum(demandHoursCount)}`}
              icon={problemHours ? AlertTriangle : CheckCircle2}
              color={problemHours ? '#fb7185' : '#34d399'}
              hint={`дефицит: ${summary.deficitHoursCount} · риск: ${summary.riskHoursCount} · покрытие цели ${summary.targetCoveragePct == null ? '—' : `${summary.targetCoveragePct}%`}`}
            />
          </div>

          <ForecastPanel model={model} />

          <Card className="planning-card planning-main-card">
            <div className="planning-card-head">
              <div>
                <h3 className="card-title">Распределение по часам</h3>
                <p className="card-subtitle">
                  Спрос — прогноз новых чатов в час; «нужно» — минимально для взятия всех новых и с резервом под цели
                  итерации ≤ {TARGET_ITERATION_MIN} мин и решения ≤ {TARGET_SOLUTION_MIN} мин. Ёмкость учитывает обеды,
                  10-минутные перерывы и отсутствия.
                </p>
              </div>
              <div className="planning-legend">
                <Badge tone="green" dot>В цели</Badge>
                <Badge tone="amber" dot>Высокая загрузка</Badge>
                <Badge tone="red" dot>Дефицит</Badge>
              </div>
            </div>
            <HourlyTable model={model} />
            <div className="planning-summary-line">
              <span>Спрос за день: <b>{fmtNum1(summary.totalDemand)}</b> чатов</span>
              <span>Ёмкость по графикам: <b>{fmtNum1(summary.totalCapacity)}</b> чатов</span>
              <span>Средняя загрузка: <b>{summary.overallUtilization == null ? '—' : `${Math.round(summary.overallUtilization * 100)}%`}</b></span>
              <span>Покрытие спроса: <b>{summary.coverageDemandPct == null ? '—' : `${summary.coverageDemandPct}%`}</b></span>
            </div>
          </Card>

          <div className="planning-grid-2">
            <CategoryPanel model={model} />
            <AbsencesPanel model={model} />
          </div>

          <Card className="planning-card planning-main-card">
            <div className="planning-card-head">
              <div>
                <h3 className="card-title">Сотрудники в графике на дату</h3>
                <p className="card-subtitle">
                  Распределение по категориям, сменам, обеду, перерывам и расчётной ёмкости; ночные смены учитываются
                  с переходом через полночь.
                </p>
              </div>
              <Badge tone="violet" dot>{fmtNum(model.employeeRows.length)} строк</Badge>
            </div>
            <EmployeesPlanTable model={model} />
          </Card>

          <Card className="planning-card planning-method-card">
            <div className="planning-card-head">
              <div>
                <h3 className="card-title">Как считается</h3>
                <p className="card-subtitle">Прозрачные допущения первичной модели — их можно уточнять по мере накопления истории</p>
              </div>
              <Info size={18} className="planning-method-icon" />
            </div>
            <ul className="planning-method-list">
              <li>
                <b>Нормы категорий:</b> 3 / 3+ — 3,5 чата/ч; 2 / 2+ — 4 чата/ч; 1 / 1+ — 4,5 чата/ч.
                Ёмкость сотрудника в час = норма × доступные минуты / 60.
              </li>
              <li>
                <b>Обед и перерывы:</b> из смены вычитается обед; в каждый полный час, кроме первого и последнего часа смены
                и часа до/после обеда, закладывается 10-минутный перерыв. Ночные смены автоматически переносят часы после
                полуночи на следующий день.
              </li>
              <li>
                <b>Отсутствия:</b> сотрудники с отпуском/больничным/отгулом на дату исключаются из доступной ёмкости
                (по данным реестра отсутствий Saby).
              </li>
              <li>
                <b>Спрос:</b> прогноз новых чатов по часам — предыдущий день (40%), те же дни недели прошлых недель (35%),
                исторические дни/месяцы (25%). Если истории за прошлые дни ещё нет, берётся доступный день и помечается
                резервный расчёт.
              </li>
              <li>
                <b>Цели по итерации и решению:</b> чтобы держать итерацию ≤ {TARGET_ITERATION_MIN} мин и завершение
                консультации ≤ {TARGET_SOLUTION_MIN} мин, планируется резерв мощности: целевая загрузка{' '}
                {Math.round(model.utilizationTarget * 100)}% от ёмкости. Если ёмкость ниже спроса — дефицит (новые чаты
                не успевают брать); если между спросом и целью — высокая загрузка (риск просрочки итерации/решения).
              </li>
              <li>
                <b>Ограничение модели:</b> пока это баланс по часам без полноценной очереди и многозадачности (сотрудник
                может вести несколько чатов одновременно). Резерв целевой загрузки — первичный способ учесть риск
                просрочки; после загрузки исторических месяцев и уточнения данных модель можно расширить.
              </li>
            </ul>
          </Card>

          <div className="page-note">
            <Coffee size={14} />
            Планирование использует графики смен из истории Saby и чатовые тайминги. Исторические месяцы появятся
            автоматически после загрузки данных в раздел «Сбор срезов» — веса прогноза подхватят их без ручной настройки.
          </div>
        </>
      )}
    </div>
  );
}
