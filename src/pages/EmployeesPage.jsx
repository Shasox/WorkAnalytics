import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  CalendarClock,
  Clock,
  Coffee,
  GraduationCap,
  Info,
  Search,
  Target,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import {
  fmtDateTime, fmtDayLabel, fmtNum, fmtRange, initials,
} from '../lib/format';
import {
  Badge,
  Card,
  EmptyState,
  PageHeader,
  StatCard,
} from '../components/ui';
import {
  ABSENCE_CATEGORY_LABELS,
  absencesOnDate,
  buildEmployeeProfiles,
  buildScheduleSlots,
  categoryLabelOf,
  categoryRateInfo,
  dayLong,
  dayShort,
  fmtHM,
  fmtMinutesHuman,
  fmtShiftRange,
  round1,
  weekdayShort,
} from '../lib/planning';

const BRANCH_TONES = {
  'ЭДО': 'violet',
  'EDI': 'blue',
  'Подключение роуминга': 'amber',
  'Премиум поддержка ЭДО, ЭПД и EDI': 'green',
  'Администраторы': 'neutral',
};

// ФИО руководителя по умолчанию для групп без назначенного руководителя.
// В репозитории используется нейтральное значение; локально можно задать
// в .env.local (VITE_DEFAULT_MANAGER_NAME) — файл исключён из git.
const DEFAULT_MANAGER_NAME = String(import.meta.env.VITE_DEFAULT_MANAGER_NAME || '').trim() || 'Руководитель';

function matches(value, q) {
  return String(value || '').toLowerCase().includes(q);
}

function normName(value) {
  return String(value || '').trim().toLowerCase();
}

function fmtNum1(n) {
  const v = round1(n);
  return Number.isInteger(v) ? fmtNum(v) : v.toFixed(1).replace('.', ',');
}

const kpiNumFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });

/** Числовое значение KPI для карточки сотрудника (пусто → «—»). */
function fmtKpiValue(value) {
  if (value == null || value === '') return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return kpiNumFormat.format(n);
}

/** Значение дополнительного KPI-показателя с единицей измерения. */
function fmtKpiIndicator(indicator) {
  if (!indicator) return '—';
  const value = fmtKpiValue(indicator.value);
  if (value === '—') return value;
  if (!indicator.unit) return value;
  return indicator.unit === '%' ? `${value}%` : `${value} ${indicator.unit}`;
}

function kpiToneClass(met) {
  if (met == null) return 'is-empty';
  return met ? 'is-good' : 'is-bad';
}

/**
 * Уровень FG: good — цель «не менее 90» достигнута (90 включительно);
 * partial — 80–90, зачёт 50%; bad — ниже 80; null — нет оценки.
 */
function fgLevelOf(value, threshold = 90, partialMin = 80) {
  if (value == null || value === '' || !Number.isFinite(Number(value))) return null;
  const n = Number(value);
  if (n >= Number(threshold)) return 'good';
  if (n >= Number(partialMin)) return 'partial';
  return 'bad';
}

function fgToneClass(level) {
  if (level == null) return 'is-empty';
  if (level === 'good') return 'is-good';
  if (level === 'partial') return 'is-warn';
  return 'is-bad';
}

function fgLevelLabel(level) {
  if (level == null) return 'нет оценки';
  if (level === 'good') return 'цель достигнута';
  if (level === 'partial') return 'частично 50%';
  return 'ниже цели';
}

/** Сотрудник KPI-схемы в зафиксированном снимке МПСП (по ID, затем по ФИО). */
function findKpiEmployee(kpiSnap, employee) {
  const list = kpiSnap?.kpi?.employees || [];
  if (!employee || !list.length) return null;
  const id = employee.id != null ? String(employee.id) : '';
  const name = normName(employee.name);
  return list.find((e) => id && e?.id != null && String(e.id) === id)
    || list.find((e) => normName(e?.name) === name)
    || null;
}

function resolveGroupManager(group, bundle) {
  const rawManager = String(group.manager || '').trim();
  const isFallback = !rawManager;
  const managerName = rawManager || DEFAULT_MANAGER_NAME;
  const profile = bundle?.profiles?.get(managerName) || null;
  const inGroup = (group.employees || []).find((e) => normName(e.name) === normName(managerName));
  if (inGroup) {
    return {
      managerName,
      isFallback: false,
      card: {
        ...inGroup,
        name: inGroup.name || managerName,
        isChief: true,
        isManagerCard: true,
        isDefaultManager: false,
      },
    };
  }
  return {
    managerName,
    isFallback,
    card: {
      id: `manager-${group.id}`,
      name: managerName,
      position: profile?.position || (isFallback ? 'Руководитель (по умолчанию)' : 'Руководитель группы'),
      dept: group.name,
      group: group.name,
      isChief: true,
      isIntern: false,
      isManagerCard: true,
      isVirtualManager: true,
      isDefaultManager: isFallback,
    },
  };
}

function EmployeeCardModal({ dataset, bundle, employee, group, kpiSnap, onClose }) {
  useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const profile = bundle.profiles.get(employee.name) || null;
  const latestDate = bundle.latestScheduleDate;
  const latestRecord = profile?.scheduleByDate?.[latestDate] || profile?.latestSchedule || null;
  const categoryInfo = profile?.categoryInfo || categoryRateInfo(employee.position || latestRecord?.position);
  const chatLines = profile?.chatLines || [];
  const absences = profile?.absences || [];
  const currentAbsences = absencesOnDate(profile, latestDate);
  const slots = latestRecord ? buildScheduleSlots(latestRecord, categoryInfo) : [];
  const capacityChats = slots.reduce((sum, s) => sum + s.capacityChats, 0);
  const availableMinutes = slots.reduce((sum, s) => sum + s.availableMinutes, 0);
  const breakHours = slots.filter((s) => s.breakEligible).length;
  const lunchMinutes = slots.reduce((sum, s) => sum + s.lunchMinutes, 0);
  const isManager = Boolean(
    employee.isManagerCard
    || employee.isChief
    || normName(employee.name) === normName(group.managerResolved || group.manager)
    || profile?.managerOf?.includes(group.name),
  );
  const scheduleHistory = (bundle.scheduleDays || [])
    .slice(-7)
    .map((date) => ({
      date,
      record: profile?.scheduleByDate?.[date] || null,
    }))
    .reverse();
  const isAbsentNow = currentAbsences.length > 0;

  // KPI сотрудника из зафиксированного снимка МПСП выбранного закрытого дня.
  const kpiEmployee = findKpiEmployee(kpiSnap, employee);
  const kpiInfo = kpiSnap?.kpi || null;
  const kpiIndicators = Array.isArray(kpiEmployee?.indicators) ? kpiEmployee.indicators : [];
  const kpiFgThreshold = Number(kpiInfo?.stats?.fg?.threshold ?? 90);
  const kpiFgPartialMin = Number(kpiInfo?.stats?.fg?.partialMin ?? 80);
  const kpiCsatThreshold = Number(kpiInfo?.stats?.csat?.threshold ?? 4.5);
  const kpiFgValue = kpiEmployee?.fg;
  const kpiCsatValue = kpiEmployee?.csat;
  const kpiFgLevel = fgLevelOf(kpiFgValue, kpiFgThreshold, kpiFgPartialMin);
  const kpiCsatMet = kpiCsatValue != null && Number.isFinite(Number(kpiCsatValue))
    ? Number(kpiCsatValue) > kpiCsatThreshold
    : null;

  return (
    <div
      className="modal-backdrop emp-modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="emp-modal" role="dialog" aria-modal="true" aria-label={`Карточка сотрудника: ${employee.name}`}>
        <div className="emp-modal-head">
          <div className="emp-modal-person">
            <span className={`avatar avatar-lg ${isManager ? 'is-chief' : ''}`}>
              {initials(employee.name)}
            </span>
            <div className="emp-modal-person-text">
              <div className="emp-modal-name-row">
                <h2>{employee.name}</h2>
                {isManager ? <span className="mini-tag is-chief">руководитель</span> : null}
                {employee.isDefaultManager ? <span className="mini-tag">по умолчанию</span> : null}
                {employee.isIntern ? <span className="mini-tag is-intern">стажёр</span> : null}
                {isAbsentNow ? <Badge tone="rose" dot>Отсутствует на {dayShort(latestDate)}</Badge> : null}
              </div>
              <div className="emp-modal-position">{employee.position || profile?.position || 'Должность не указана'}</div>
              <div className="emp-modal-dept">
                {group.name}
                {group.branch ? ` · ${group.branch}` : ''}
                {group.managerResolved ? ` · руководитель: ${group.managerResolved}` : ''}
              </div>
            </div>
          </div>
          <button type="button" className="collect-icon-btn" onClick={onClose} aria-label="Закрыть карточку">
            <X size={16} />
          </button>
        </div>

        <div className="emp-modal-grid">
          <section className="emp-modal-card">
            <div className="emp-modal-card-head">
              <CalendarClock size={15} />
              <h3>График{latestDate ? ` на ${dayLong(latestDate)}` : ''}</h3>
            </div>
            {latestRecord ? (
              <>
                <div className="emp-modal-shift-row">
                  <b>{fmtShiftRange(latestRecord.planStart, latestRecord.planEnd)}</b>
                  {isAbsentNow
                    ? <Badge tone="rose" dot>Отсутствует</Badge>
                    : <Badge tone="green" dot>В графике</Badge>}
                </div>
                {latestRecord.scheduleName ? (
                  <div className="emp-modal-muted">{latestRecord.scheduleName}</div>
                ) : null}
                <div className="emp-modal-facts">
                  <div>
                    <span><Coffee size={12} /> Обед</span>
                    <b>{latestRecord.lunch?.start && latestRecord.lunch?.end
                      ? `${latestRecord.lunch.start}–${latestRecord.lunch.end}${latestRecord.lunch.minutes ? ` (${latestRecord.lunch.minutes} мин)` : ''}`
                      : 'не задан'}</b>
                  </div>
                  <div>
                    <span><Clock size={12} /> Факт прихода / ухода</span>
                    <b>
                      {latestRecord.factStart != null ? fmtHM(latestRecord.factStart) : '—'}
                      {' / '}
                      {latestRecord.factEnd != null ? fmtHM(latestRecord.factEnd) : '—'}
                    </b>
                  </div>
                  <div>
                    <span>Перерывы 10 мин</span>
                    <b>{breakHours ? `${breakHours} ч × 10 мин` : 'нет часов для перерыва'}</b>
                  </div>
                  <div>
                    <span>Ёмкость по графику</span>
                    <b>{fmtNum1(capacityChats)} чатов · {fmtMinutesHuman(availableMinutes)}</b>
                  </div>
                </div>
                {latestRecord.violations?.length ? (
                  <div className="emp-modal-warning">
                    <AlertTriangle size={13} />
                    <span>
                      Отклонений по графику: {latestRecord.violations.length}
                      {latestRecord.violations.slice(0, 2).map((v) => v.text || v.title).filter(Boolean).length
                        ? ` — ${latestRecord.violations.slice(0, 2).map((v) => v.text || v.title).filter(Boolean).join('; ')}`
                        : ''}
                    </span>
                  </div>
                ) : null}
              </>
            ) : (
              <div className="emp-modal-muted">
                На {latestDate ? dayLong(latestDate) : 'последнюю дату'} нет данных графика (выходной или график не загружен).
              </div>
            )}
          </section>

          <section className="emp-modal-card">
            <div className="emp-modal-card-head">
              <UserCheck size={15} />
              <h3>Категория и чатовая нагрузка</h3>
            </div>
            <div className="emp-modal-shift-row">
              <b>{categoryInfo ? categoryLabelOf(categoryInfo) : '—'}</b>
              {categoryInfo?.assumed
                ? <Badge tone="amber">норма по умолчанию</Badge>
                : <Badge tone="violet">{categoryInfo?.group}</Badge>}
            </div>
            <div className="emp-modal-muted">
              Норма планирования: <b>{categoryInfo?.rateLabel || '—'}</b>
            </div>
            <div className="emp-modal-facts">
              <div>
                <span>Чатовых линий</span>
                <b>{chatLines.length ? chatLines.join(', ') : 'не участвует в чатах'}</b>
              </div>
              <div>
                <span>Обработано чатов в истории</span>
                <b>{fmtNum(profile?.chatProcessedIds?.size || 0)}</b>
              </div>
              <div>
                <span>Сессий / сегментов</span>
                <b>{fmtNum(profile?.chatSessions || 0)}</b>
              </div>
              <div>
                <span>Обед в графике</span>
                <b>{lunchMinutes ? fmtMinutesHuman(lunchMinutes) : '—'}</b>
              </div>
            </div>
          </section>

          <section className="emp-modal-card">
            <div className="emp-modal-card-head">
              <AlertTriangle size={15} />
              <h3>Отсутствия</h3>
            </div>
            {currentAbsences.length ? (
              <div className="emp-modal-current-absences">
                {currentAbsences.map((a) => (
                  <div className="emp-modal-absence-row" key={`${a.start}-${a.end}-${a.type}`}>
                    <Badge tone={a.category === 'sick_leave' ? 'amber' : a.category === 'vacation' ? 'violet' : 'blue'}>
                      {a.type || a.categoryLabel}
                    </Badge>
                    <span>{dayShort(a.start)}–{dayShort(a.end)}</span>
                    {a.comment ? <span className="emp-modal-muted">{a.comment}</span> : null}
                  </div>
                ))}
              </div>
            ) : (
              <div className="emp-modal-muted">
                На {latestDate ? dayShort(latestDate) : 'дату'} отсутствий нет.
              </div>
            )}
            {absences.length ? (
              <div className="emp-modal-absences-history">
                <div className="emp-modal-subtitle">История отсутствий (отпуска, больничные, отгулы)</div>
                {absences.slice(0, 6).map((a) => (
                  <div className="emp-modal-absence-row" key={`${a.start}-${a.end}-${a.type}`}>
                    <span className="emp-modal-absence-cat">
                      {ABSENCE_CATEGORY_LABELS[a.category] || a.categoryLabel}:
                    </span>
                    <b>{a.type || a.categoryLabel}</b>
                    <span>{dayShort(a.start)}–{dayShort(a.end)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="emp-modal-muted">В загруженной истории отсутствий нет.</div>
            )}
          </section>
        </div>

        {kpiEmployee ? (
          <section className="emp-modal-kpi" aria-label="KPI сотрудника на закрытый день МПСП">
            <div className="emp-modal-kpi-head">
              <div className="emp-modal-card-head">
                <Target size={15} />
                <h3>KPI на закрытый день МПСП</h3>
              </div>
              <div className="emp-modal-kpi-meta">
                <span>{fmtDayLabel(kpiSnap.day)}</span>
                <span>зафиксировано {fmtDateTime(kpiSnap.fixedAt)}</span>
                {kpiInfo?.schemeId ? <span>KPI-схема {kpiInfo.schemeId}</span> : null}
                {kpiInfo?.period ? (
                  <span>{fmtRange(kpiInfo.period.dateStart, kpiInfo.period.dateEnd)}</span>
                ) : null}
              </div>
            </div>

            <div className="emp-kpi-highlights">
              <div className={`emp-kpi-highlight ${fgToneClass(kpiFgLevel)}`}>
                <div className="emp-kpi-highlight-top">
                  <span className="emp-kpi-highlight-label">FG · оценка качества</span>
                  <span className={`emp-kpi-status ${fgToneClass(kpiFgLevel)}`}>
                    {fgLevelLabel(kpiFgLevel)}
                  </span>
                </div>
                <div className="emp-kpi-highlight-value">{fmtKpiValue(kpiFgValue)}</div>
                <div className="emp-kpi-highlight-target">
                  Цель: FG ≥ {fmtKpiValue(kpiFgThreshold)} (80–90 — зачёт 50%)
                </div>
              </div>

              <div className={`emp-kpi-highlight ${kpiToneClass(kpiCsatMet)}`}>
                <div className="emp-kpi-highlight-top">
                  <span className="emp-kpi-highlight-label">CSAT · оценка клиента</span>
                  <span className={`emp-kpi-status ${kpiToneClass(kpiCsatMet)}`}>
                    {kpiCsatMet == null ? 'нет оценки' : kpiCsatMet ? 'цель достигнута' : 'ниже цели'}
                  </span>
                </div>
                <div className="emp-kpi-highlight-value">{fmtKpiValue(kpiCsatValue)}</div>
                <div className="emp-kpi-highlight-target">
                  Цель: CSAT &gt; {fmtKpiValue(kpiCsatThreshold)}
                </div>
              </div>
            </div>

            {kpiIndicators.length ? (
              <div className="emp-kpi-indicators-wrap">
                <div className="emp-kpi-subtitle">Другие показатели KPI сотрудника</div>
                <div className="emp-kpi-indicators">
                  {kpiIndicators.map((ind) => (
                    <div className="emp-kpi-indicator" key={ind.key || ind.label}>
                      <span>{ind.label}</span>
                      <b>{fmtKpiIndicator(ind)}</b>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="emp-modal-muted emp-kpi-empty-extra">
                Дополнительные показатели KPI в этом снимке не сохранены — доступны только FG и CSAT.
              </div>
            )}

            <div className="emp-kpi-footnote">
              Значения зафиксированы вместе с МПСП за {fmtDayLabel(kpiSnap.day)} и не меняются
              при последующих обновлениях данных.
            </div>
          </section>
        ) : null}

        <section className="emp-modal-history">
          <div className="emp-modal-history-head">
            <div className="emp-modal-card-head">
              <Clock size={15} />
              <h3>История смен за доступные дни</h3>
            </div>
            <span className="emp-modal-muted">перерывы 10 мин/час не за первый/последний час и не час до/после обеда</span>
          </div>
          <div className="table-wrap emp-modal-history-wrap">
            <table className="data-table emp-modal-table">
              <thead>
                <tr>
                  <th>Дата</th>
                  <th>Смена</th>
                  <th>Обед</th>
                  <th className="num">Факт</th>
                  <th className="num">Отклонения</th>
                </tr>
              </thead>
              <tbody>
                {scheduleHistory.map(({ date, record }) => (
                  <tr key={date} className={!record ? 'is-empty-day' : undefined}>
                    <td className="nowrap">
                      <b>{dayShort(date)}</b>
                      <span className="emp-modal-day-weekday">{weekdayShort(date)}</span>
                    </td>
                    <td>
                      {record ? (
                        <>
                          <b>{fmtShiftRange(record.planStart, record.planEnd)}</b>
                          {record.scheduleName ? <div className="emp-modal-table-sub">{record.scheduleName}</div> : null}
                        </>
                      ) : (
                        <span className="muted">Нет смены / выходной</span>
                      )}
                    </td>
                    <td className="nowrap">
                      {record?.lunch?.start && record?.lunch?.end
                        ? `${record.lunch.start}–${record.lunch.end}`
                        : '—'}
                    </td>
                    <td className="num nowrap">
                      {record
                        ? `${record.factStart != null ? fmtHM(record.factStart) : '—'} / ${record.factEnd != null ? fmtHM(record.factEnd) : '—'}`
                        : '—'}
                    </td>
                    <td className="num">
                      {record?.violations?.length
                        ? <Badge tone="amber">{fmtNum(record.violations.length)}</Badge>
                        : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <div className="emp-modal-note">
          <Info size={13} />
          Карточка объединяет реестр сотрудников, графики смен, отсутствия и чатовую статистику. Данные обновляются
          вместе с датасетом; расчёт ёмкости учитывает обед и 10-минутные перерывы по правилам планирования.
        </div>
      </div>
    </div>
  );
}

export default function EmployeesPage({ dataset }) {
  const registry = dataset.employees || {};
  const groups = registry.groups || [];
  const bundle = useMemo(() => buildEmployeeProfiles(dataset), [dataset]);
  const [query, setQuery] = useState('');
  const [branch, setBranch] = useState('all');
  const [groupFilter, setGroupFilter] = useState('all');
  const [selectedEmployee, setSelectedEmployee] = useState(null);

  // KPI-показатели сотрудников из зафиксированных снимков МПСП. По умолчанию —
  // последний закрытый день; при наличии нескольких снимков день можно выбрать.
  const kpiDayOptions = useMemo(
    () => Object.keys(dataset.mpsp?.days || {}).sort().reverse(),
    [dataset.mpsp],
  );
  const [kpiDay, setKpiDay] = useState(null);
  const activeKpiDay = kpiDay && dataset.mpsp?.days?.[kpiDay]
    ? kpiDay
    : (dataset.mpsp?.latestDay || kpiDayOptions[0] || null);
  const kpiSnap = activeKpiDay ? dataset.mpsp?.days?.[activeKpiDay] || null : null;
  const kpiFgThreshold = Number(kpiSnap?.kpi?.stats?.fg?.threshold ?? 90);
  const kpiFgPartialMin = Number(kpiSnap?.kpi?.stats?.fg?.partialMin ?? 80);
  const kpiCsatThreshold = Number(kpiSnap?.kpi?.stats?.csat?.threshold ?? 4.5);

  const branches = useMemo(
    () => [...new Set(groups.map((g) => g.branch).filter(Boolean))],
    [groups],
  );
  const groupOptions = useMemo(() => (
    groups
      .filter((g) => branch === 'all' || g.branch === branch)
      .slice()
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'ru'))
  ), [groups, branch]);

  const stats = useMemo(() => {
    const all = groups.flatMap((g) => g.employees || []);
    const resolvedManagers = new Set(groups.map((g) => String(g.manager || '').trim() || DEFAULT_MANAGER_NAME));
    return {
      total: all.length,
      groups: groups.length,
      managers: resolvedManagers.size,
      interns: all.filter((e) => e.isIntern).length,
      departments: new Set(all.map((e) => e.dept).filter(Boolean)).size,
    };
  }, [groups]);

  const visibleGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const result = [];
    for (const group of groups) {
      if (branch !== 'all' && group.branch !== branch) continue;
      if (groupFilter !== 'all' && String(group.id) !== String(groupFilter)) continue;
      const { managerName, isFallback, card: managerCard } = resolveGroupManager(group, bundle);
      const orderedCards = [
        { ...managerCard, isChief: true, isManagerCard: true },
        ...(group.employees || [])
          .filter((e) => normName(e.name) !== normName(managerName))
          .map((e) => ({ ...e })),
      ];
      const groupMatch = q && [group.name, group.manager, managerName, group.branch].some((v) => matches(v, q));
      const employees = q && !groupMatch
        ? orderedCards.filter((e) => [e.name, e.position, e.dept, e.group, group.name].some((v) => matches(v, q)))
        : orderedCards;
      if (q && !groupMatch && employees.length === 0) continue;
      result.push({
        ...group,
        managerResolved: managerName,
        managerFallback: isFallback,
        visibleEmployees: employees,
        totalEmployeesCount: (group.employees || []).length + (managerCard.isVirtualManager ? 1 : 0),
      });
    }
    return result;
  }, [groups, query, branch, groupFilter, bundle]);

  useEffect(() => {
    if (!selectedEmployee) return undefined;
    const onKey = (event) => {
      if (event.key === 'Escape') setSelectedEmployee(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [selectedEmployee]);

  const shownPeople = visibleGroups.reduce((sum, g) => sum + g.visibleEmployees.length, 0);

  if (!groups.length) {
    return (
      <div className="page">
        <PageHeader
          eyebrow="Структура"
          title="Сотрудники"
          subtitle="Реестр сотрудников по подразделениям и руководителям"
        />
        <Card>
          <EmptyState
            title="Реестр сотрудников ещё не синхронизирован"
            text="Нажмите «Обновить данные» в боковой панели — ГестAPPо запросит актуальную оргструктуру и состав сотрудников в Saby."
          />
        </Card>
      </div>
    );
  }

  const subtitleParts = [
    'Актуальный реестр из Saby',
    `${fmtNum(stats.total)} сотрудников`,
    `${fmtNum(stats.groups)} групп и отделов`,
  ];
  if (registry.syncedAt) subtitleParts.push(`обновлено ${fmtDateTime(registry.syncedAt)}`);

  const handleBranchChange = (value) => {
    setBranch(value);
    if (groupFilter !== 'all') {
      const selected = groups.find((g) => String(g.id) === String(groupFilter));
      if (selected && value !== 'all' && selected.branch !== value) setGroupFilter('all');
    }
  };

  return (
    <div className="page">
      <PageHeader
        eyebrow="Структура"
        title="Сотрудники"
        subtitle={subtitleParts.join(' · ')}
        actions={
          <div className="employees-toolbar">
            <label className="select-wrap">
              <span className="select-label">Направление</span>
              <select
                className="select"
                value={branch}
                onChange={(e) => handleBranchChange(e.target.value)}
              >
                <option value="all">Все направления</option>
                {branches.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </label>
            <label className="select-wrap">
              <span className="select-label">Группа</span>
              <select
                className="select employees-group-select"
                value={groupFilter}
                onChange={(e) => setGroupFilter(e.target.value)}
              >
                <option value="all">Все группы</option>
                {groupOptions.map((g) => (
                  <option key={g.id} value={g.id}>{g.name}</option>
                ))}
              </select>
            </label>
            {kpiDayOptions.length > 1 ? (
              <label className="select-wrap">
                <span className="select-label">KPI на закрытый день</span>
                <select
                  className="select employees-kpi-select"
                  value={activeKpiDay || ''}
                  onChange={(e) => setKpiDay(e.target.value)}
                  aria-label="Закрытый день МПСП для KPI сотрудников"
                >
                  {kpiDayOptions.map((day) => (
                    <option key={day} value={day}>{fmtDayLabel(day)}</option>
                  ))}
                </select>
              </label>
            ) : null}
            <div className="search-box employees-search">
              <Search size={15} />
              <input
                type="search"
                placeholder="Поиск по ФИО, должности, группе…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          </div>
        }
      />

      <div className="stats-grid stats-grid-4">
        <StatCard
          label="Сотрудников в реестре"
          value={fmtNum(stats.total)}
          icon={Users}
          color="#7c8cff"
          hint={`${fmtNum(stats.departments)} подразделений`}
        />
        <StatCard
          label="Групп и отделов"
          value={fmtNum(stats.groups)}
          icon={Building2}
          color="#60a5fa"
          hint={`${fmtNum(branches.length)} направлений`}
        />
        <StatCard
          label="Руководителей"
          value={fmtNum(stats.managers)}
          icon={UserCheck}
          color="#34d399"
          hint="во главе групп"
        />
        <StatCard
          label="Стажёров"
          value={fmtNum(stats.interns)}
          icon={GraduationCap}
          color="#fbbf24"
          hint="в стажёрских группах"
        />
      </div>

      <div className="org-summary-line">
        <span>
          Показано групп: <b>{fmtNum(visibleGroups.length)}</b> из {fmtNum(groups.length)}
        </span>
        <span>
          Сотрудников: <b>{fmtNum(shownPeople)}</b>
        </span>
        {registry.historyCount > 1 ? (
          <span className="muted">снимков реестра в истории: {fmtNum(registry.historyCount)}</span>
        ) : null}
        {kpiSnap ? (
          <span className="org-kpi-context">
            KPI на закрытый день <b>{fmtDayLabel(kpiSnap.day)}</b> · зафиксировано{' '}
            <b>{fmtDateTime(kpiSnap.fixedAt)}</b>
          </span>
        ) : null}
        <span className="org-summary-hint">Нажмите на карточку сотрудника — откроются график, отсутствия, чатовая нагрузка и KPI</span>
      </div>

      {visibleGroups.length === 0 ? (
        <Card>
          <EmptyState
            title="Ничего не найдено"
            text="Попробуйте изменить направление, группу или поисковый запрос."
          />
        </Card>
      ) : (
        <div className="org-groups">
          {visibleGroups.map((group) => (
            <Card key={group.id} className="org-group">
              <div className="org-group-head">
                <div className="org-group-title-wrap">
                  <span className="org-group-icon">
                    <Users size={17} />
                  </span>
                  <div>
                    <h3 className="org-group-title">{group.name}</h3>
                    <div className="org-group-meta">
                      <span className="org-manager">
                        Руководитель: <b>{group.managerResolved || DEFAULT_MANAGER_NAME}</b>
                        {group.managerFallback ? (
                          <span className="org-manager-fallback">по умолчанию</span>
                        ) : null}
                      </span>
                      {group.branch ? (
                        <Badge tone={BRANCH_TONES[group.branch] || 'neutral'}>{group.branch}</Badge>
                      ) : null}
                    </div>
                  </div>
                </div>
                <span className="org-group-count">
                  {fmtNum(group.visibleEmployees.length)} чел.
                </span>
              </div>

              <div className="org-people">
                {group.visibleEmployees.map((emp) => {
                  const isManager = Boolean(
                    emp.isManagerCard
                    || emp.isChief
                    || normName(emp.name) === normName(group.managerResolved || group.manager),
                  );
                  const kpiEmployee = kpiSnap ? findKpiEmployee(kpiSnap, emp) : null;
                  const kpiFgLevel = fgLevelOf(kpiEmployee?.fg, kpiFgThreshold, kpiFgPartialMin);
                  const kpiCsatMet = kpiEmployee?.csat != null && Number.isFinite(Number(kpiEmployee.csat))
                    ? Number(kpiEmployee.csat) > kpiCsatThreshold
                    : null;
                  return (
                    <button
                      type="button"
                      className={`org-person ${isManager ? 'is-manager' : ''}`}
                      key={emp.id || `${group.id}-${emp.name}`}
                      onClick={() => setSelectedEmployee({ employee: emp, group })}
                      title="Открыть карточку сотрудника"
                    >
                      <span className={`avatar ${isManager ? 'is-chief' : ''}`}>
                        {initials(emp.name)}
                      </span>
                      <span className="org-person-info">
                        <span className="org-person-name-row">
                          <span className="org-person-name">{emp.name}</span>
                          {isManager ? <span className="mini-tag is-chief">руководитель</span> : null}
                          {emp.isDefaultManager ? <span className="mini-tag">по умолчанию</span> : null}
                          {emp.isIntern ? <span className="mini-tag is-intern">стажёр</span> : null}
                        </span>
                        <span className="org-person-sub">
                          {emp.position || 'Должность не указана'}
                        </span>
                        <span className="org-person-dept">{emp.dept || group.name}</span>
                        {kpiEmployee ? (
                          <span
                            className="org-person-kpi"
                            title={`KPI на закрытый день МПСП ${fmtDayLabel(kpiSnap.day)} (зафиксировано ${fmtDateTime(kpiSnap.fixedAt)}): FG ${fmtKpiValue(kpiEmployee.fg)} — ${fgLevelLabel(kpiFgLevel)} · CSAT ${fmtKpiValue(kpiEmployee.csat)}`}
                          >
                            <span className={`org-kpi-chip ${fgToneClass(kpiFgLevel)}`}>
                              <span className="org-kpi-chip-label">FG</span>
                              <b>{fmtKpiValue(kpiEmployee.fg)}</b>
                            </span>
                            <span className={`org-kpi-chip ${kpiToneClass(kpiCsatMet)}`}>
                              <span className="org-kpi-chip-label">CSAT</span>
                              <b>{fmtKpiValue(kpiEmployee.csat)}</b>
                            </span>
                            <span className="org-kpi-date">{dayShort(kpiSnap.day)}</span>
                          </span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            </Card>
          ))}
        </div>
      )}

      {selectedEmployee ? (
        <EmployeeCardModal
          dataset={dataset}
          bundle={bundle}
          employee={selectedEmployee.employee}
          group={selectedEmployee.group}
          kpiSnap={kpiSnap}
          onClose={() => setSelectedEmployee(null)}
        />
      ) : null}
    </div>
  );
}
