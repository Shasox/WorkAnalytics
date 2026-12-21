import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Info,
  ListChecks,
  MessagesSquare,
  RotateCcw,
  Shuffle,
  Timer,
} from 'lucide-react';
import {
  Badge,
  Card,
  EmptyState,
  PageHeader,
  StatCard,
} from '../components/ui';
import { fmtNum } from '../lib/format';
import { dayLong, dayShort, weekdayShort } from '../lib/planning';
import {
  distributionDays,
  distributionLines,
  fmtDistClock,
  fmtDistWait,
  simulateChatDistribution,
} from '../lib/distribution';

const LOG_PAGE = 150;

const LOG_FILTERS = [
  { id: 'all', label: 'Все события' },
  { id: 'assign', label: 'Выдачи' },
  { id: 'return', label: 'Возвраты клиентов' },
  { id: 'timeout', label: 'Таймауты' },
  { id: 'answer', label: 'Ответы' },
  { id: 'close', label: 'Закрытия' },
  { id: 'status', label: 'Рабочий статус' },
  { id: 'queue', label: 'Очередь' },
];

const RETURN_OUTCOME_META = {
  owner: { tone: 'green', label: 'возвращён своему сотруднику' },
  'timed_out_other': { tone: 'amber', label: '> 1 мин → передан другому свободному' },
  'timed_out_owner_later': { tone: 'blue', label: '> 1 мин → позже снова своему из общей очереди' },
  'timed_out_waiting': { tone: 'amber', label: '> 1 мин → остался в общей очереди' },
  'released_assigned': { tone: 'blue', label: 'приоритет снят на перерыве/обеде → выдан' },
  'released_waiting': { tone: 'amber', label: 'приоритет снят на перерыве/обеде → остался в очереди' },
  'owner_off_assigned': { tone: 'neutral', label: 'сотрудник не на смене → выдан' },
  'owner_off_waiting': { tone: 'amber', label: 'сотрудник не на смене → остался в очереди' },
  'owner_unknown_assigned': { tone: 'neutral', label: 'изначальный сотрудник не определён → выдан' },
  'owner_unknown_waiting': { tone: 'amber', label: 'изначальный сотрудник не определён → в очереди' },
  'owner_waiting': { tone: 'blue', label: 'ещё ждёт своего сотрудника (на конец дня)' },
};

function fmtShifts(op) {
  const shifts = op?.shifts || [];
  if (!shifts.length) return '—';
  return shifts
    .map((s) => `${fmtDistClock(s.startMs)}–${fmtDistClock(s.endMs)}`)
    .join(', ');
}

function fmtMetric(ms) {
  return ms == null ? '—' : fmtDistWait(ms);
}

function fmtSignedPct(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  return `${n.toFixed(2).replace('.', ',')}`;
}

function buildLogCounts(logs) {
  const counts = { all: logs.length };
  for (const log of logs) {
    counts[log.category] = (counts[log.category] || 0) + 1;
  }
  return counts;
}

function chatLink(chatId, uuid) {
  if (!chatId) return <span className="muted">—</span>;
  if (uuid) {
    return (
      <a
        className="chat-id-chip chat-id-link"
        href={`https://online.saby.ru/consultations/${uuid}`}
        target="_blank"
        rel="noopener noreferrer"
        title={`Открыть чат #${chatId} в Saby`}
      >
        #{chatId}
      </a>
    );
  }
  return <span className="chat-id-chip" title={`Чат #${chatId}`}>#{chatId}</span>;
}

function chatColor(chatId) {
  const s = String(chatId || '');
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) | 0;
  h = Math.abs(h);
  return {
    stroke: `hsl(${h % 360} 68% 66%)`,
    lane: 3 + (h % 4) * 2,
  };
}

function LogEventCell({ log }) {
  if (!log.detail) return null;
  return (
    <div className="dist-log-event" title={`${log.title}${log.detail ? ` — ${log.detail}` : ''}`}>
      <div className="dist-log-detail">{log.detail}</div>
    </div>
  );
}

export default function PlanningDistributionPage({ dataset }) {
  const lines = useMemo(() => distributionLines(dataset), [dataset]);
  const defaultLine = dataset?.chats?.line?.folder || dataset?.chats?.line?.key
    || lines[0]?.folder || lines[0]?.key || '';
  const [lineKey, setLineKey] = useState(defaultLine);
  const [day, setDay] = useState('');
  const days = useMemo(() => distributionDays(dataset, lineKey), [dataset, lineKey]);
  const selectedDay = days.includes(day) ? day : (days[days.length - 1] || '');
  const [logFilter, setLogFilter] = useState('all');
  const [opFilter, setOpFilter] = useState('');
  const [query, setQuery] = useState('');
  const [logLimit, setLogLimit] = useState(LOG_PAGE);

  const sim = useMemo(() => {
    if (!dataset || !selectedDay) return null;
    return simulateChatDistribution(dataset, { lineKey, day: selectedDay });
  }, [dataset, lineKey, selectedDay]);

  useEffect(() => {
    setLogLimit(LOG_PAGE);
  }, [selectedDay, lineKey, logFilter, opFilter, query]);

  useEffect(() => {
    if (!opFilter) return;
    if (sim?.ok && !sim.operators.some((o) => o.id === opFilter)) setOpFilter('');
  }, [sim, opFilter]);

  const logCounts = useMemo(() => buildLogCounts(sim?.ok ? sim.logs : []), [sim]);

  const filteredLogs = useMemo(() => {
    if (!sim?.ok) return [];
    const q = query.trim().toLowerCase().replace(/^#/, '');
    return sim.logs.filter((log) => {
      if (logFilter !== 'all' && log.category !== logFilter) return false;
      if (opFilter && log.opId !== opFilter) return false;
      if (q) {
        const hay = `${log.chatId || ''} ${log.opName || ''} ${log.title || ''} ${log.detail || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [sim, logFilter, opFilter, query]);

  const visibleLogs = filteredLogs.slice(0, logLimit);
  const visibleReturns = (sim?.ok ? sim.priorityReturns : []).slice().reverse();

  // Линии связи событий одного чата в журнале: для каждой строки с чатом
  // рисуем точку в левой колонке, а последовательные события одного чата
  // соединяем тонкой линией (цвет и «дорожка» зависят от ID чата).
  const logInnerRef = useRef(null);
  const logTbodyRef = useRef(null);
  const [linkOverlay, setLinkOverlay] = useState({ height: 0, paths: [], dots: [] });

  useLayoutEffect(() => {
    const inner = logInnerRef.current;
    const tbody = logTbodyRef.current;
    if (!inner || !tbody) {
      setLinkOverlay((prev) => (
        prev.height || prev.paths.length || prev.dots.length ? { height: 0, paths: [], dots: [] } : prev
      ));
      return undefined;
    }
    let raf = 0;
    const measure = () => {
      const innerRect = inner.getBoundingClientRect();
      const rows = [...tbody.querySelectorAll('tr[data-chat]')];
      const groups = new Map();
      for (const tr of rows) {
        const chat = tr.getAttribute('data-chat');
        if (!chat) continue;
        const rect = tr.getBoundingClientRect();
        const y = Math.round((rect.top - innerRect.top + rect.height / 2) * 10) / 10;
        if (!groups.has(chat)) groups.set(chat, { ys: [], color: chatColor(chat) });
        groups.get(chat).ys.push(y);
      }
      const paths = [];
      const dots = [];
      groups.forEach((group, chat) => {
        const multi = group.ys.length > 1;
        for (const y of group.ys) {
          dots.push({ y, color: group.color.stroke, multi, chat });
        }
        if (!multi) return;
        const laneX = group.color.lane;
        for (let i = 1; i < group.ys.length; i += 1) {
          const y1 = group.ys[i - 1];
          const y2 = group.ys[i];
          const r = Math.min(3, Math.max(0.5, (y2 - y1) / 2));
          const d = `M 13 ${y1} L ${laneX + r} ${y1} Q ${laneX} ${y1} ${laneX} ${y1 + r} L ${laneX} ${y2 - r} Q ${laneX} ${y2} ${laneX + r} ${y2} L 13 ${y2}`;
          paths.push({ d, color: group.color.stroke });
        }
      });
      setLinkOverlay({ height: inner.offsetHeight, paths, dots });
    };
    raf = requestAnimationFrame(measure);
    const ro = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(measure);
      })
      : null;
    ro?.observe(tbody);
    window.addEventListener('resize', measure);
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [visibleLogs]);

  const controls = (
    <div className="planning-controls dist-controls">
      <label className="select-wrap">
        <span className="select-label">Дата</span>
        <select
          className="select"
          value={selectedDay}
          onChange={(e) => setDay(e.target.value)}
          disabled={!days.length}
        >
          {!days.length ? <option value="">Нет живых дней</option> : null}
          {[...days].reverse().map((d) => (
            <option key={d} value={d}>{dayShort(d)} · {weekdayShort(d)}</option>
          ))}
        </select>
      </label>
      <label className="select-wrap">
        <span className="select-label">Линия чатов</span>
        <select
          className="select"
          value={lineKey}
          onChange={(e) => { setLineKey(e.target.value); setOpFilter(''); }}
        >
          {lines.map((line) => {
            const value = line.folder || line.key;
            return <option key={value} value={value}>{line.name}</option>;
          })}
        </select>
      </label>
    </div>
  );

  const header = (
    <PageHeader
      eyebrow="Планирование · Распределение"
      title="Распределение чатов"
      subtitle="Симулятор бота автораспределения на фактических данных раздела «Чаты»: очередь, загруженность сотрудников и приоритетные возвраты клиентов"
      actions={controls}
    />
  );

  if (!sim || !sim.ok) {
    return (
      <div className="page planning-page dist-page">
        {header}
        <Card className="planning-card">
          <EmptyState
            title="Нет данных для симуляции распределения"
            text={sim?.message || 'За выбранный день и линию нет живых срезов и таймингов чатов. Симуляция доступна по дням, за которые фоновая выгрузка собрала срезы раздела «Чаты».'}
          />
        </Card>
      </div>
    );
  }

  const { summary } = sim;
  const { priority, real } = summary;
  const counts = logCounts;
  const filters = LOG_FILTERS.filter((f) => f.id === 'all' || (counts[f.id] || 0) > 0 || f.id === logFilter);
  const queueLeftAtEnd = summary.queuedAtEnd + summary.priorityAtEnd;
  const returnCounts = sim.priorityReturns.reduce((acc, r) => {
    acc[r.outcome] = (acc[r.outcome] || 0) + 1;
    return acc;
  }, {});

  return (
    <div className="page planning-page dist-page">
      {header}

      <div className="stats-grid stats-grid-4 planning-stats">
        <StatCard
          label="Чатов в симуляции"
          value={fmtNum(summary.totalJobs)}
          icon={MessagesSquare}
          color="#7c8cff"
          hint={`новых: ${fmtNum(summary.newChats)} · возвратов клиентов: ${fmtNum(summary.clientReturns)}`}
        />
        <StatCard
          label="Выдано из очереди"
          value={fmtNum(summary.assigned)}
          icon={Shuffle}
          color="#60a5fa"
          hint={`ср. ожидание ${fmtMetric(summary.avgWaitMs)} · макс. ${fmtMetric(summary.maxWaitMs)} · ждали в очереди: ${fmtNum(summary.waitedInQueue)}`}
        />
        <StatCard
          label="Приоритетные возвраты"
          value={fmtNum(priority.total)}
          icon={RotateCcw}
          color="#a78bfa"
          hint={`своему сотруднику ≤ 1 мин: ${fmtNum(priority.toOwner)} · снято по таймауту: ${fmtNum(priority.timedOut)} · не на смене: ${fmtNum(priority.ownerOffShift)}`}
        />
        <StatCard
          label="Максимальная очередь"
          value={fmtNum(summary.maxQueueLen)}
          icon={Timer}
          color="#fbbf24"
          hint={`на конец дня в очереди: ${fmtNum(queueLeftAtEnd)} · ждали > 1 мин: ${fmtNum(summary.waitedMoreThanMinute)}`}
        />
      </div>

      <div className="planning-note dist-source-note">
        <Info size={14} />
        <span>
          День {dayLong(selectedDay)} · линия «{sim.lineName}» · чатов: {fmtNum(summary.totalJobs)} ·
          сотрудников в распределении: {fmtNum(summary.operatorsTotal)} (рабочий статус по фактическому графику
          активности Saby: {fmtNum(summary.operatorsSchedule)}, по активности в чатах: {fmtNum(summary.operatorsFromChats)});
          исключены сотрудники «Премиум поддержки»: {fmtNum(summary.operatorsExcluded)}.
          Симуляция показывает, как распределял бы чаты бот с описанной логикой, — это модель, а не воспроизведение Saby.
        </span>
      </div>

      <Card className="planning-card dist-checks-card">
        <div className="planning-card-head">
          <div>
            <h3 className="card-title">Проверка корректности логики бота</h3>
            <p className="card-subtitle">
              Автоматические проверки правил по журналу симуляции и сравнение с фактической картиной дня
            </p>
          </div>
          <div className="planning-legend">
            <Badge tone={sim.checks.every((c) => c.ok) ? 'green' : 'amber'} dot>
              {sim.checks.filter((c) => c.ok).length} из {sim.checks.length} проверок пройдено
            </Badge>
          </div>
        </div>
        <div className="dist-check-list">
          {sim.checks.map((check) => {
            const warn = !check.ok || check.tone === 'amber';
            const Icon = warn ? AlertTriangle : CheckCircle2;
            return (
              <div key={check.id} className={`dist-check ${warn ? 'is-warn' : 'is-ok'}`}>
                <Icon size={16} />
                <div className="dist-check-body">
                  <div className="dist-check-head">
                    <b>{check.label}</b>
                    <span className="dist-check-value">{check.value}</span>
                  </div>
                  <div className="dist-check-detail">{check.detail}</div>
                </div>
              </div>
            );
          })}
        </div>
        <div className="dist-facts">
          <div>
            <span>Ср. ожидание чата: симуляция</span>
            <b>{fmtMetric(summary.avgWaitMs)}</b>
            <em>медиана {fmtMetric(summary.medianWaitMs)}</em>
          </div>
          <div>
            <span>Ср. ожидание чата: факт Saby</span>
            <b>{fmtMetric(real.avgWaitMs)}</b>
            <em>медиана {fmtMetric(real.medianWaitMs)} · макс. {fmtMetric(real.maxWaitMs)}</em>
          </div>
          <div>
            <span>Совпадение сотрудника с фактом</span>
            <b>{real.opMatchPct == null ? '—' : `${real.opMatchPct}%`}</b>
            <em>{fmtNum(real.opMatchCount)} из {fmtNum(real.opComparableCount)} чатов · в симуляции макс. ожидание {fmtMetric(summary.maxWaitMs)}</em>
          </div>
          <div>
            <span>Итог по чатам дня</span>
            <b>{fmtNum(summary.assigned)} / {fmtNum(summary.totalJobs)} выдано</b>
            <em>закрыто {fmtNum(summary.closed)} · открыто на конец дня {fmtNum(summary.openAtEnd)} · в очереди {fmtNum(queueLeftAtEnd)}</em>
          </div>
        </div>
      </Card>

      <Card className="planning-card dist-log-card">
        <div className="planning-card-head">
          <div>
            <h3 className="card-title">Логи автораспределения</h3>
            <p className="card-subtitle">
              Время, сотрудник, чатов в работе, чаты к обработке, чат, краткое событие и детали. Нажмите на фильтр,
              чтобы оставить только нужные события.
            </p>
          </div>
          <div className="planning-legend">
            <Badge tone="violet" dot>{fmtNum(filteredLogs.length)} событий</Badge>
          </div>
        </div>
        <div className="dist-log-toolbar">
          <div className="dist-filter-chips" role="tablist" aria-label="Тип событий">
            {filters.map((f) => (
              <button
                key={f.id}
                type="button"
                className={`dist-chip ${logFilter === f.id ? 'is-active' : ''}`}
                onClick={() => setLogFilter(f.id)}
              >
                {f.label}
                <span>{fmtNum(counts[f.id] || 0)}</span>
              </button>
            ))}
          </div>
          <div className="dist-log-inputs">
            <label className="select-wrap dist-op-select">
              <span className="select-label">Сотрудник</span>
              <select className="select" value={opFilter} onChange={(e) => setOpFilter(e.target.value)}>
                <option value="">Все сотрудники</option>
                {sim.operators.map((op) => (
                  <option key={op.id} value={op.id}>{op.name} · выдач {op.assigned}</option>
                ))}
              </select>
            </label>
            <label className="dist-search-wrap">
              <span className="select-label">Поиск</span>
              <input
                className="select dist-search-input"
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Чат #, сотрудник…"
              />
            </label>
          </div>
        </div>

        {filteredLogs.length === 0 ? (
          <EmptyState title="Нет событий по фильтру" text="Измените тип событий, сотрудника или поисковый запрос." />
        ) : (
          <>
            <div className="dist-log-legend">
              <span><b>Чаты к обработке:</b> «Новые» — ещё не взяты в работу и ждут свободного сотрудника; «Возвраты» — клиент вернулся в чат, но он не может быть назначен изначальному сотруднику (тот занят или не на смене).</span>
              <span className="dist-log-legend-lines">Линии слева связывают события одного чата.</span>
            </div>
            <div className="table-wrap planning-table-wrap dist-log-wrap">
              <div className="dist-log-inner" ref={logInnerRef}>
                <svg
                  className="dist-log-links"
                  width="26"
                  height={linkOverlay.height || 0}
                  aria-hidden="true"
                >
                  {linkOverlay.paths.map((p, i) => (
                    <path
                      key={`p${i}`}
                      d={p.d}
                      stroke={p.color}
                      strokeOpacity="0.42"
                      strokeWidth="1.2"
                      fill="none"
                    />
                  ))}
                  {linkOverlay.dots.map((d, i) => (
                    <circle
                      key={`d${i}`}
                      cx="13"
                      cy={d.y}
                      r={d.multi ? 2.4 : 1.9}
                      fill={d.color}
                      fillOpacity={d.multi ? 0.65 : 0.32}
                    />
                  ))}
                </svg>
                <table className="data-table planning-table dist-log-table">
                  <colgroup>
                    <col className="dlc-link" />
                    <col className="dlc-time" />
                    <col className="dlc-op" />
                    <col className="dlc-work" />
                    <col className="dlc-queue" />
                    <col className="dlc-chat" />
                    <col className="dlc-event" />
                    <col className="dlc-detail" />
                  </colgroup>
                  <thead>
                    <tr>
                      <th className="dist-log-linkcol" aria-hidden="true" />
                      <th>Время</th>
                      <th>Сотрудник</th>
                      <th className="num">Чатов в работе</th>
                      <th className="num" title="Новые — ещё не взятые в работу и ждут свободного сотрудника; Возвраты — клиент вернулся в чат, но он не может быть назначен изначальному сотруднику">
                        Чаты к обработке
                      </th>
                      <th>Чат</th>
                      <th>Событие</th>
                      <th>Детали</th>
                    </tr>
                  </thead>
                  <tbody ref={logTbodyRef}>
                    {visibleLogs.map((log) => (
                      <tr
                        key={log.seq}
                        data-chat={log.chatId || ''}
                        className={`dist-log-row is-${log.tone || 'neutral'}`}
                      >
                        <td className="dist-log-linkcol" aria-hidden="true" />
                        <td className="nowrap dist-log-time">{log.time}</td>
                        <td className="dist-log-op">
                          {log.opName || <span className="muted">—</span>}
                        </td>
                        <td className="num dist-log-inwork">
                          {log.inWork == null ? <span className="muted">—</span> : <b>{log.inWork}</b>}
                        </td>
                        <td className="dist-log-queue">
                          <span className={log.queueNew > 0 ? 'is-hot' : ''} title="Новые чаты, ещё не взятые в работу">
                            Новые: <b>{log.queueNew ?? 0}</b>
                          </span>
                          <span className={log.queueReturned > 0 ? 'is-hot' : ''} title="Возвраты клиентов, ожидающие выдачи">
                            Возвраты: <b>{log.queueReturned ?? 0}</b>
                          </span>
                        </td>
                        <td className="dist-log-chat">{chatLink(log.chatId, log.chatUuid)}</td>
                        <td className="dist-log-event-col">
                          <span className={`dist-evt is-${log.tone || 'neutral'}`}>
                            {log.short || log.title}
                          </span>
                        </td>
                        <td>
                          <LogEventCell log={log} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            {filteredLogs.length > visibleLogs.length ? (
              <div className="load-more-row">
                <span className="pagination-info">
                  Показано {fmtNum(visibleLogs.length)} из {fmtNum(filteredLogs.length)}
                </span>
                <button
                  type="button"
                  className="btn-ghost btn-inline"
                  onClick={() => setLogLimit((n) => n + LOG_PAGE)}
                >
                  Показать ещё {fmtNum(Math.min(LOG_PAGE, filteredLogs.length - visibleLogs.length))}
                </button>
              </div>
            ) : null}
          </>
        )}
      </Card>

      <Card className="planning-card dist-returns-card">
        <div className="planning-card-head">
          <div>
            <h3 className="card-title">Возвраты клиентов и приоритет</h3>
            <p className="card-subtitle">
              Каждый возврат клиента: за кем закреплён приоритет, сколько ждал и кому в итоге выдан чат
            </p>
          </div>
          <div className="planning-legend">
            <Badge tone="green" dot>своему ≤ 1 мин: {fmtNum(priority.toOwner)}</Badge>
            <Badge tone="amber" dot>снято по таймауту: {fmtNum(priority.timedOut)}</Badge>
            <Badge tone="neutral" dot>не на смене: {fmtNum(priority.ownerOffShift)}</Badge>
          </div>
        </div>
        {!visibleReturns.length ? (
          <EmptyState title="Возвратов клиентов не было" text="За выбранный день повторных обращений клиентов в закрытые чаты нет." />
        ) : (
          <div className="table-wrap planning-table-wrap dist-returns-wrap">
            <table className="data-table planning-table dist-returns-table">
              <thead>
                <tr>
                  <th>Время</th>
                  <th>Чат</th>
                  <th>Изначальный сотрудник</th>
                  <th className="num">Ожидание</th>
                  <th>Итог</th>
                </tr>
              </thead>
              <tbody>
                {visibleReturns.map((r) => {
                  const meta = RETURN_OUTCOME_META[r.outcome] || { tone: 'neutral', label: r.outcome };
                  const waitText = r.waitMs == null ? '—' : fmtDistWait(r.waitMs);
                  let outcomeText = meta.label;
                  if (r.assignedOther && r.assignedOpName) outcomeText += `: ${r.assignedOpName}`;
                  if (r.outcome === 'owner_waiting' && r.deadlineMs) outcomeText += ` · до ${fmtDistClock(r.deadlineMs)}`;
                  return (
                    <tr key={`${r.atMs}-${r.chatId}-${r.session}`}>
                      <td className="nowrap dist-log-time">{r.time}</td>
                      <td className="nowrap">
                        {chatLink(r.chatId, r.uuid)}
                        {r.session > 1 ? <span className="planning-cell-sub">сессия {r.session}</span> : null}
                      </td>
                      <td>{r.ownerName || <span className="muted">не определён</span>}</td>
                      <td className="num nowrap">{waitText}</td>
                      <td>
                        <Badge tone={meta.tone} dot>{outcomeText}</Badge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {Object.keys(returnCounts).length ? (
          <div className="planning-summary-line dist-returns-summary">
            <span>Всего возвратов: <b>{fmtNum(priority.total)}</b></span>
            <span>Своему сотруднику в пределах минуты: <b>{fmtNum(priority.toOwner)}</b></span>
            <span>Передано другому свободному после таймаута: <b>{fmtNum(priority.timedOutReassigned)}</b></span>
            <span>Снято из-за перерыва/обеда: <b>{fmtNum(priority.releasedByStatus)}</b></span>
            <span>Сотрудник не на смене: <b>{fmtNum(priority.ownerOffShift)}</b></span>
          </div>
        ) : null}
      </Card>

      <Card className="planning-card dist-ops-card">
        <div className="planning-card-head">
          <div>
            <h3 className="card-title">Загрузка сотрудников: симуляция и факт</h3>
            <p className="card-subtitle">
              Как бот распределил бы чаты между сотрудниками в линии и как это выглядело в фактических данных «Чатов» за день
            </p>
          </div>
          <div className="planning-legend">
            <Badge tone="violet" dot>{fmtNum(sim.operators.length)} сотрудников</Badge>
          </div>
        </div>
        <div className="table-wrap planning-table-wrap dist-ops-wrap">
          <table className="data-table planning-table dist-ops-table">
            <thead>
              <tr>
                <th>Сотрудник</th>
                <th>Рабочий статус</th>
                <th className="num">Выдано / обработано</th>
                <th className="num">Ср. ответ</th>
                <th className="num">Макс. / ср. в работе</th>
                <th className="num">Приоритетных / потеряно</th>
                <th className="num">Факт: взято чатов</th>
                <th className="num">Факт: ср. / макс. в работе</th>
              </tr>
            </thead>
            <tbody>
              {sim.operators.map((op) => (
                <tr key={op.id}>
                  <td>
                    <div className="planning-person">
                      <b>{op.name}</b>
                      <span>{op.group || op.position || '—'}</span>
                    </div>
                  </td>
                  <td>
                    <div className="dist-op-status">
                      <Badge tone={op.source === 'schedule' ? 'blue' : 'neutral'}>
                        {op.source === 'schedule' ? 'график активности' : 'активность в чатах'}
                      </Badge>
                      <span className="dist-op-shifts">{fmtShifts(op)}</span>
                    </div>
                  </td>
                  <td className="num nowrap"><b>{fmtNum(op.assigned)}</b> / {fmtNum(op.answered)}</td>
                  <td className="num nowrap">{op.avgAnswerMs == null ? '—' : fmtMetric(op.avgAnswerMs)}</td>
                  <td className="num nowrap">{fmtNum(op.maxInWork)} / {fmtSignedPct(op.avgInWork)}</td>
                  <td className="num nowrap">
                    {fmtNum(op.priorityAssigned)}
                    <span className="muted"> / </span>
                    {op.priorityLost ? <span className="dist-bad">{fmtNum(op.priorityLost)}</span> : '0'}
                  </td>
                  <td className="num">{fmtNum(op.realTakenCount)}</td>
                  <td className="num nowrap">
                    {op.realAvgWork == null ? '—' : `${fmtSignedPct(op.realAvgWork)} / ${fmtNum(op.realMaxWork)}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="planning-grid-2 dist-method-grid">
        <Card className="planning-card dist-method-card">
          <div className="planning-card-head">
            <div>
              <h3 className="card-title">Как работает бот в симуляции</h3>
              <p className="card-subtitle">Правила автораспределения, которые проверяются на реальных данных дня</p>
            </div>
            <ListChecks size={18} className="planning-method-icon" />
          </div>
          <ul className="planning-method-list">
            <li>
              <b>Выход на смену:</b> когда у сотрудника включился рабочий статус (начало смены или возврат с перерыва/обеда)
              и он свободен — из очереди выдаётся первый чат.
            </li>
            <li>
              <b>После ответа:</b> сотрудник ответил в чате — он снова свободен, и бот выдаёт следующий чат из очереди.
              Пока сотрудник не ответил в выданном чате, новый чат ему не выдаётся.
            </li>
            <li>
              <b>Возврат клиента:</b> если клиент вернулся в чат, который вёл сотрудник, чат встаёт в приоритетную очередь
              к этому же сотруднику на {fmtDistWait(sim.priorityWaitMs)}. Освободился в пределах минуты — чат снова у него.
            </li>
            <li>
              <b>Таймаут приоритета:</b> если сотрудник не освободился за минуту, чат снимается с приоритета и
              выдаётся другому свободному сотруднику; если свободных нет — ждёт в общей очереди.
            </li>
            <li>
              <b>Баланс выдачи:</b> среди свободных сотрудников приоритет у того, кто обработал меньше чатов (ответил
              клиенту) — например, при 5 обработанных против 10 следующий чат получит первый. При равенстве — кто быстрее
              отвечает (меньше среднее время первого ответа), затем дольше без выдачи. Приоритет динамический: счётчики
              растут, и сотрудник, который быстрее отвечает, чаще освобождается и получает больше чатов.
            </li>
            <li>
              <b>Очередь:</b> обычные чаты и снятые с приоритета чаты выдаются по FIFO (кто раньше поступил / вернулся).
            </li>
            <li>
              <b>Перерывы и обед:</b> обед берётся из графика; в каждый полный час смены (кроме первого и последнего часа
              смены и часа до/после обеда) закладывается регламентный перерыв 10 минут. Время перерыва внутри часа
              распределяется по сотрудникам детерминированно (20/30/40/50-я минута), чтобы перерывы не совпадали у всех.
            </li>
            <li>
              <b>Премиум поддержка:</b> сотрудники группы «Премиум поддержка ЭДО, ЭПД и EDI» исключены из распределения
              и подсчёта — учитываются только сотрудники линии.
            </li>
            <li>
              <b>Ограничения модели:</b> не учитываются навыки, группы и каналы, ручные возвраты чатов в очередь и переводы
              между линиями. Время обработки берётся из факта (взятие → первый ответ, ответ → завершение) и переносится
              на того сотрудника, которому бот выдал чат.
            </li>
          </ul>
        </Card>
        <Card className="planning-card dist-method-card">
          <div className="planning-card-head">
            <div>
              <h3 className="card-title">Откуда берутся данные</h3>
              <p className="card-subtitle">Фактические срезы, тайминги и графики активности за выбранный день</p>
            </div>
            <Info size={18} className="planning-method-icon" />
          </div>
          <ul className="planning-method-list">
            <li>
              <b>Очередь и поступления:</b> живые тайминги чатов раздела «Чаты» — момент поступления в линию
              (<code>lineArrivalAt</code> / старт сессии) и повторные сессии клиента после закрытия.
            </li>
            <li>
              <b>Рабочий статус:</b> фактический график активности Saby — начало и конец смены и обед; перерывы —
              регламентные 10 минут в час по правилу планирования (кроме первого/последнего часа смены и часа до/после
              обеда). Если сотрудник не сопоставлен с графиком или смена ночная через полночь — статус восстанавливается
              по активности в чатах (живые срезы и тайминги; разрыв больше 30 минут — перерыв или новая смена).
            </li>
            <li>
              <b>Кто участвует:</b> сотрудники линии из срезов и таймингов «Чатов»; сотрудники «Премиум поддержки»
              исключаются из пула распределения и списка подсчёта.
            </li>
            <li>
              <b>Загруженность:</b> счётчики «В работе» из живых срезов раздела «Чаты» используются для сравнения
              «симуляция ↔ факт» (среднее и максимальное число чатов в работе, фактически взятые чаты).
            </li>
            <li>
              <b>Приоритет по возвратам:</b> повторная сессия чата планируется после закрытия предыдущей сессии с той же
              паузой, которая была в фактических данных.
            </li>
            <li>
              <b>Что смотреть:</b> фильтр «Возвраты клиентов» и «Таймауты» показывает работу приоритета; фильтр
              «Выдачи» — кому и когда бот выдавал чаты; столбец «Чаты к обработке» — сколько новых и вернувшихся чатов
              ждут выдачи; линии слева связывают события одного чата; ссылки в столбце «Чат» открывают чат в Saby.
            </li>
          </ul>
          <div className="planning-note dist-method-note">
            <Clock size={14} />
            <span>
              Логи и симуляция пересчитываются мгновенно при смене даты или линии. Данные не изменяются — это
              расчёт «поверх» датасета.
            </span>
          </div>
        </Card>
      </div>
    </div>
  );
}
