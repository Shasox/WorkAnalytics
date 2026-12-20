import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Clock, Phone, RefreshCw } from 'lucide-react';
import { Badge, Card, EmptyState, PageHeader } from '../components/ui';
import { fmtDateTime, fmtDuration, fmtNum } from '../lib/format';

const REFRESH_INTERVAL_MS = 30000;

const SUMMARY_TILES = [
  { key: 'total', label: 'Операторов на линиях', tone: 'violet' },
  { key: 'onCall', label: 'На звонке', tone: 'blue' },
  { key: 'available', label: 'Доступны', tone: 'green' },
  { key: 'paused', label: 'На паузе', tone: 'amber' },
  { key: 'unavailable', label: 'Недоступны', tone: 'neutral' },
  { key: 'clientsWaiting', label: 'Клиентов в очереди', tone: 'blue' },
  { key: 'avgWaitSec', label: 'Ср. ожидание', tone: 'neutral', duration: true },
  { key: 'maxWaitSec', label: 'Макс. ожидание', tone: 'neutral', duration: true },
];

const STATUS_FILTERS = [
  { key: 'all', label: 'Все' },
  { key: 'onCall', label: 'На звонке' },
  { key: 'paused', label: 'На паузе' },
  { key: 'available', label: 'Доступны' },
  { key: 'unavailable', label: 'Недоступны' },
];

function unavailableCount(counts) {
  return (Number(counts?.unavailable) || 0)
    + (Number(counts?.error) || 0)
    + (Number(counts?.unknown) || 0);
}

function fmtWait(sec) {
  if (sec == null || sec === '' || !Number.isFinite(Number(sec))) return '—';
  return fmtDuration(Number(sec));
}

function pluralLines(count) {
  const n = Math.abs(Number(count) || 0);
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'линия';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'линии';
  return 'линий';
}

function operatorMatchesFilter(op, filter) {
  if (filter === 'all') return true;
  if (filter === 'onCall') return Boolean(op.onCall);
  if (filter === 'paused') return op.statusKey === 'paused';
  if (filter === 'available') return op.statusKey === 'available';
  if (filter === 'unavailable') {
    return ['unavailable', 'error', 'unknown'].includes(op.statusKey);
  }
  return true;
}

function TelephonyLineCard({ line }) {
  const [statusFilter, setStatusFilter] = useState('all');
  const counts = line.counts || {};
  const unavailable = unavailableCount(counts);
  const operators = useMemo(
    () => (line.operators || []).filter((op) => operatorMatchesFilter(op, statusFilter)),
    [line.operators, statusFilter],
  );
  const filterCounts = {
    all: line.operators?.length || 0,
    onCall: counts.onCall || 0,
    paused: counts.paused || 0,
    available: counts.available || 0,
    unavailable,
  };

  return (
    <Card className="telephony-line-card">
      <div className="telephony-line-head">
        <div className="telephony-line-title-wrap">
          <div className="telephony-line-title">{line.title}</div>
          <div className="telephony-line-meta">
            {line.folder ? <Badge tone="blue">{line.folder}</Badge> : null}
            {line.number ? <span>Номер линии: <b>{line.number}</b></span> : null}
            <span>Операторов: <b>{fmtNum(counts.total || 0)}</b></span>
          </div>
        </div>
        <div className="telephony-queue-stats">
          <div className="telephony-queue-item">
            <span>Клиентов в очереди</span>
            <b>{fmtNum(line.queue?.waiting || 0)}</b>
          </div>
          <div className="telephony-queue-item" title="Среднее время ожидания клиентов в очереди">
            <span>Ср. ожидание</span>
            <b>{fmtWait(line.queue?.avgWaitSec)}</b>
          </div>
          <div className="telephony-queue-item" title="Максимальное время ожидания клиентов в очереди">
            <span>Макс. ожидание</span>
            <b>{fmtWait(line.queue?.maxWaitSec)}</b>
          </div>
        </div>
      </div>

      <div className="telephony-status-strip">
        <span className="telephony-status-pill is-total">
          Всего <b>{fmtNum(counts.total || 0)}</b>
        </span>
        <span className="telephony-status-pill is-call">
          На звонке <b>{fmtNum(counts.onCall || 0)}</b>
        </span>
        <span className="telephony-status-pill is-free">
          Доступны <b>{fmtNum(counts.available || 0)}</b>
        </span>
        <span className="telephony-status-pill is-pause">
          На паузе <b>{fmtNum(counts.paused || 0)}</b>
        </span>
        <span className="telephony-status-pill is-offline">
          Недоступны <b>{fmtNum(unavailable)}</b>
        </span>
      </div>

      <div className="telephony-operator-filters" role="group" aria-label={`Фильтр операторов линии ${line.title}`}>
        {STATUS_FILTERS.map((filter) => (
          <button
            key={filter.key}
            type="button"
            className={`metric-chip telephony-operator-filter ${statusFilter === filter.key ? 'is-active' : ''}`}
            onClick={() => setStatusFilter(filter.key)}
          >
            {filter.label} <span className="metric-chip-count">{fmtNum(filterCounts[filter.key] || 0)}</span>
          </button>
        ))}
      </div>

      <div className="table-wrap telephony-operators-wrap">
        {operators.length === 0 ? (
          <div className="telephony-operators-empty">Операторов с выбранным статусом нет</div>
        ) : (
          <table className="data-table telephony-operators-table">
            <thead>
              <tr>
                <th>Оператор</th>
                <th>Подразделение</th>
                <th>Внутренний номер</th>
                <th>Статус</th>
              </tr>
            </thead>
            <tbody>
              {operators.map((op) => (
                <tr key={op.uuid || `${line.id}-${op.name}`}>
                  <td>
                    <div className="telephony-operator-cell">
                      <span>{op.fullName || op.name}</span>
                      {op.position ? <span className="telephony-operator-position">{op.position}</span> : null}
                    </div>
                  </td>
                  <td>{op.department || <span className="muted">—</span>}</td>
                  <td className="nowrap">{op.phone || <span className="muted">—</span>}</td>
                  <td>
                    <Badge tone={op.statusTone || 'neutral'} dot>{op.statusLabel || 'Нет данных'}</Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </Card>
  );
}

export default function TelephonyPage() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);

  const load = useCallback(async (force = false, silent = false) => {
    if (!silent) {
      if (force) setRefreshing(true);
      else setLoading(true);
    }
    setError(null);
    try {
      const res = await fetch(`/api/telephony${force ? '?force=1' : ''}`, { cache: 'no-store' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setData(json);
    } catch (err) {
      setError(String(err?.message || err || 'Не удалось загрузить данные телефонии'));
    } finally {
      if (!silent) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    load(false, false);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') load(true, true);
    }, REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [load]);

  const lineGroups = useMemo(() => {
    const groups = [];
    const map = new Map();
    for (const line of data?.lines || []) {
      const key = line.folder || '__main__';
      if (!map.has(key)) {
        const group = {
          key,
          title: line.folder || 'Линии ЭДО',
          lines: [],
        };
        map.set(key, group);
        groups.push(group);
      }
      map.get(key).lines.push(line);
    }
    return groups;
  }, [data]);

  const header = (
    <PageHeader
      eyebrow="Телефония"
      title="Телефония"
      actions={(
        <div className="telephony-toolbar">
          <span className="telephony-updated">
            {data?.fetchedAt ? `Обновлено: ${fmtDateTime(data.fetchedAt)}` : loading ? 'Загрузка…' : 'Нет данных'}
          </span>
          <button
            type="button"
            className="btn-ghost btn-inline telephony-refresh-btn"
            onClick={() => load(true, false)}
            disabled={loading || refreshing}
          >
            <RefreshCw size={14} className={loading || refreshing ? 'spin' : ''} />
            {loading || refreshing ? 'Обновление…' : 'Обновить'}
          </button>
        </div>
      )}
    />
  );

  if (!data && loading) {
    return (
      <div className="page">
        {header}
        <Card>
          <EmptyState
            title="Загрузка данных телефонии…"
            text="Запрашиваем линии, очереди и статусы операторов из Saby (/page/telephony-employees)."
          />
        </Card>
      </div>
    );
  }

  if (!data && error) {
    return (
      <div className="page">
        {header}
        <Card>
          <EmptyState
            title="Не удалось загрузить данные телефонии"
            text={`${error}. Проверьте сессию Saby в data/saby-session.json и повторите обновление.`}
          />
        </Card>
      </div>
    );
  }

  const summary = data?.summary || {};
  const warnings = data?.warnings || [];

  return (
    <div className="page telephony-page">
      {header}

      {error ? (
        <div className="telephony-error-banner" role="alert">
          <AlertTriangle size={14} /> Не удалось обновить данные: {error}
        </div>
      ) : null}

      <div className="telephony-summary-grid" aria-label="Сводка по телефонии">
        {SUMMARY_TILES.map((tile) => {
          const raw = summary[tile.key];
          const value = tile.duration
            ? fmtWait(raw)
            : fmtNum(Number(raw) || 0);
          return (
            <div key={tile.key} className={`telephony-summary-card is-${tile.tone}`}>
              <span className="telephony-summary-label">{tile.label}</span>
              <b className="telephony-summary-value">{value}</b>
            </div>
          );
        })}
      </div>

      <div className="telephony-source-note">
        <Phone size={14} />
        <span>
          Источник: Saby · «Сотрудники» звонковых групп ЭДО ({fmtNum(summary.lines || 0)} линий).
          Данные обновляются автоматически каждые 30 секунд.
        </span>
      </div>

      {warnings.length ? (
        <div className="telephony-warn-banner">
          <AlertTriangle size={14} />
          <div>
            {warnings.map((warning) => <div key={warning}>{warning}</div>)}
          </div>
        </div>
      ) : null}

      {lineGroups.map((group) => (
        <section key={group.key} className="telephony-group">
          <div className="telephony-group-head">
            <h2 className="telephony-group-title">{group.title}</h2>
            <span className="telephony-group-count">
              {fmtNum(group.lines.length)} {pluralLines(group.lines.length)}
            </span>
          </div>
          <div className="telephony-lines-stack">
            {group.lines.map((line) => (
              <TelephonyLineCard key={line.id} line={line} />
            ))}
          </div>
        </section>
      ))}

      <div className="page-note">
        <Clock size={14} />
        Статусы операторов: «На звонке» — входящий или исходящий звонок, «На паузе» — оператор на паузе,
        «Доступен» — готов принимать звонки, «Недоступен» — линия отключена или оператор не на смене.
      </div>
    </div>
  );
}
