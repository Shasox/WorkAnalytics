import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, ScrollText } from 'lucide-react';
import { Badge, Card, CardHeader, EmptyState, PageHeader } from '../components/ui';
import { fmtDate, fmtDateTime, fmtNum } from '../lib/format';

const MPSP_COVERAGE_LABEL = {
  none: 'нет данных',
  partial: 'меньше полдня',
  night_gap: 'без ночных данных 20–24, 0–8',
  full: 'весь день',
};

function statusTone(status) {
  const code = Number(status) || 0;
  if (code >= 500) return 'red';
  if (code >= 400) return 'amber';
  if (code >= 300) return 'blue';
  if (code >= 200) return 'green';
  return 'neutral';
}

function statusLabel(status) {
  const code = Number(status) || 0;
  if (code >= 500) return 'ошибка сервера';
  if (code === 409) return 'конфликт / недоступно';
  if (code >= 400) return 'ошибка запроса';
  if (code === 206) return 'частично';
  if (code >= 200) return 'успешно';
  return '—';
}

function methodLabel(entry) {
  if (entry.method === 'JOB' || entry.source === 'job') return '—';
  return entry.method || '—';
}

function fmtBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} КБ`;
  return `${(n / (1024 * 1024)).toFixed(1)} МБ`;
}

function chatLogKindMeta(entry) {
  if (entry?.kind === 'deleted') {
    return { label: 'Удалён / недоступен', tone: 'amber' };
  }
  return { label: 'Ошибка истории', tone: 'red' };
}

function uploadPeriodLabel(entry) {
  if (entry.dateRange?.from) {
    return entry.dateRange.to && entry.dateRange.to !== entry.dateRange.from
      ? `${entry.dateRange.from} — ${entry.dateRange.to}`
      : entry.dateRange.from;
  }
  if (entry.rangeStart) {
    return entry.rangeEnd && entry.rangeEnd !== entry.rangeStart
      ? `${entry.rangeStart} — ${entry.rangeEnd}`
      : entry.rangeStart;
  }
  if (entry.rangeLabel) return entry.rangeLabel;
  return '—';
}

export default function LogsPage({ dataset = null }) {
  const [tab, setTab] = useState('requests');
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [available, setAvailable] = useState(true);
  const [statusFilter, setStatusFilter] = useState('all');
  const [sourceFilter, setSourceFilter] = useState('all');
  const [uploadEntries, setUploadEntries] = useState([]);
  const [uploadLoading, setUploadLoading] = useState(false);
  const [uploadError, setUploadError] = useState(null);
  const [uploadAvailable, setUploadAvailable] = useState(true);
  const [uploadKind, setUploadKind] = useState('all');
  const [chatEntries, setChatEntries] = useState([]);
  const [chatLoading, setChatLoading] = useState(false);
  const [chatError, setChatError] = useState(null);
  const [chatAvailable, setChatAvailable] = useState(true);
  const [chatKind, setChatKind] = useState('all');

  const loadLogs = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    try {
      const res = await fetch(`/api/logs?limit=500&t=${Date.now()}`, { cache: 'no-store' });
      if (res.status === 404 || res.status === 405) {
        setAvailable(false);
        setEntries([]);
        setError(null);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      setEntries(Array.isArray(json.entries) ? json.entries : []);
      setAvailable(true);
      setError(null);
    } catch (err) {
      setError(err?.message || String(err));
      setAvailable(false);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  const loadUploads = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setUploadLoading(true);
    try {
      const res = await fetch(`/api/upload-logs?limit=500&t=${Date.now()}`, { cache: 'no-store' });
      if (res.status === 404 || res.status === 405) {
        setUploadAvailable(false);
        setUploadEntries([]);
        setUploadError(null);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      setUploadEntries(Array.isArray(json.entries) ? json.entries : []);
      setUploadAvailable(true);
      setUploadError(null);
    } catch (err) {
      setUploadError(err?.message || String(err));
      setUploadAvailable(false);
    } finally {
      if (!silent) setUploadLoading(false);
    }
  }, []);

  const loadChatLogs = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setChatLoading(true);
    try {
      const res = await fetch(`/api/chat-logs?limit=500&t=${Date.now()}`, { cache: 'no-store' });
      if (res.status === 404 || res.status === 405) {
        setChatAvailable(false);
        setChatEntries([]);
        setChatError(null);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      setChatEntries(Array.isArray(json.entries) ? json.entries : []);
      setChatAvailable(true);
      setChatError(null);
    } catch (err) {
      setChatError(err?.message || String(err));
      setChatAvailable(false);
    } finally {
      if (!silent) setChatLoading(false);
    }
  }, []);

  useEffect(() => {
    loadLogs();
    const id = setInterval(() => loadLogs({ silent: true }), 5000);
    return () => clearInterval(id);
  }, [loadLogs]);

  useEffect(() => {
    if (tab !== 'uploads') return undefined;
    loadUploads();
    const id = setInterval(() => loadUploads({ silent: true }), 5000);
    return () => clearInterval(id);
  }, [tab, loadUploads]);

  useEffect(() => {
    if (tab !== 'chat') return undefined;
    loadChatLogs();
    const id = setInterval(() => loadChatLogs({ silent: true }), 5000);
    return () => clearInterval(id);
  }, [tab, loadChatLogs]);

  const statusCounts = useMemo(() => {
    const map = new Map();
    for (const e of entries) {
      const code = String(e.status ?? '—');
      map.set(code, (map.get(code) || 0) + 1);
    }
    return [...map.entries()]
      .sort((a, b) => Number(b[0]) - Number(a[0]))
      .map(([code, count]) => ({ code, count }));
  }, [entries]);

  const filtered = useMemo(() => entries.filter((e) => {
    if (statusFilter !== 'all' && String(e.status) !== statusFilter) return false;
    if (sourceFilter === 'api' && e.source !== 'api') return false;
    if (sourceFilter === 'job' && e.source !== 'job') return false;
    return true;
  }), [entries, statusFilter, sourceFilter]);

  const uploadCounts = useMemo(() => {
    const counts = { all: uploadEntries.length, upload: 0, report: 0, anomaly: 0 };
    for (const e of uploadEntries) {
      if (e.kind === 'report') counts.report += 1;
      else if (e.kind === 'anomaly') counts.anomaly += 1;
      else counts.upload += 1;
    }
    return counts;
  }, [uploadEntries]);

  const filteredUploads = useMemo(() => uploadEntries.filter((e) => {
    if (uploadKind === 'upload') return e.kind !== 'report' && e.kind !== 'anomaly';
    if (uploadKind === 'report') return e.kind === 'report';
    if (uploadKind === 'anomaly') return e.kind === 'anomaly';
    return true;
  }), [uploadEntries, uploadKind]);

  const chatCounts = useMemo(() => {
    const counts = { all: chatEntries.length, deleted: 0, error: 0 };
    for (const e of chatEntries) {
      if (e.kind === 'deleted') counts.deleted += 1;
      else counts.error += 1;
    }
    return counts;
  }, [chatEntries]);

  const filteredChats = useMemo(() => chatEntries.filter((e) => {
    if (chatKind === 'deleted') return e.kind === 'deleted';
    if (chatKind === 'error') return e.kind !== 'deleted';
    return true;
  }), [chatEntries, chatKind]);

  // Выгрузка данных МПСП: актуальный KPI-снимок и зафиксированные снимки дней.
  const mpsp = dataset?.mpsp || null;
  const mpspDays = useMemo(
    () => Object.entries(mpsp?.days || {}).sort(([a], [b]) => b.localeCompare(a)),
    [mpsp],
  );
  const mpspKpi = mpsp?.kpi || null;
  const mpspKpiLoaded = Boolean(mpspKpi?.fetchedAt);
  const mpspGroupStats = useMemo(() => {
    if (!mpspKpi || !Array.isArray(mpspKpi.employees)) return [];
    const groups = Array.isArray(mpspKpi.groups) ? mpspKpi.groups : [];
    return groups.map((group) => {
      const emps = mpspKpi.employees.filter((emp) => emp.groupName === group.name);
      const fgValues = emps.map((emp) => (emp.fg == null ? null : Number(emp.fg)))
        .filter((value) => value != null && Number.isFinite(value));
      const csatValues = emps.map((emp) => (emp.csat == null ? null : Number(emp.csat)))
        .filter((value) => value != null && Number.isFinite(value));
      return {
        name: group.name,
        id: group.id,
        employees: emps.length,
        fgCount: fgValues.length,
        fgMet: fgValues.filter((value) => value >= 90).length,
        fgPartial: fgValues.filter((value) => value >= 80 && value < 90).length,
        csatCount: csatValues.length,
        csatMet: csatValues.filter((value) => value >= 4.5).length,
      };
    });
  }, [mpspKpi]);
  const mpspDetailTotals = useMemo(() => {
    const employees = Array.isArray(mpspKpi?.employees) ? mpspKpi.employees : [];
    let audits = 0;
    let lowRatings = 0;
    let ratedChats = 0;
    for (const emp of employees) {
      if (Array.isArray(emp.fgAudits)) audits += emp.fgAudits.length;
      if (Array.isArray(emp.csatLowRatings)) {
        for (const entry of emp.csatLowRatings) {
          lowRatings += Number(entry.count) || 0;
          if (Array.isArray(entry.chats)) ratedChats += entry.chats.length;
        }
      }
    }
    return { audits, lowRatings, ratedChats };
  }, [mpspKpi]);

  const refreshActive = () => (
    tab === 'uploads' ? loadUploads() : tab === 'chat' ? loadChatLogs() : loadLogs()
  );

  return (
    <div className="page logs-page">
      <PageHeader
        title="Логи API"
        subtitle="Запросы по обновлению данных и фоновые задания, история загрузок файлов, выгрузок отчётов, выгрузки данных МПСП и логи чатов"
        actions={
          <button
            type="button"
            className="btn-ghost"
            onClick={refreshActive}
            disabled={loading || uploadLoading || chatLoading}
          >
            <RefreshCw size={14} className={(loading || uploadLoading) ? 'spin' : ''} />
            Обновить
          </button>
        }
      />

      <div className="logs-tabbar segmented">
        <button
          type="button"
          className={tab === 'requests' ? 'is-active' : ''}
          onClick={() => setTab('requests')}
        >
          Журнал запросов
        </button>
        <button
          type="button"
          className={tab === 'uploads' ? 'is-active' : ''}
          onClick={() => setTab('uploads')}
        >
          Лог загрузок
          {uploadCounts.all ? <span className="logs-tab-count">{uploadCounts.all}</span> : null}
        </button>
        <button
          type="button"
          className={tab === 'chat' ? 'is-active' : ''}
          onClick={() => setTab('chat')}
        >
          Логи чатов
          {chatCounts.all ? <span className="logs-tab-count">{chatCounts.all}</span> : null}
        </button>
        <button
          type="button"
          className={tab === 'mpsp' ? 'is-active' : ''}
          onClick={() => setTab('mpsp')}
        >
          Выгрузка МПСП
          {mpspDays.length ? <span className="logs-tab-count">{mpspDays.length}</span> : null}
        </button>
      </div>

      {tab === 'requests' ? (
        <Card className="table-card">
          <CardHeader
            title="Журнал запросов"
            subtitle={
              available
                ? `Показано ${fmtNum(filtered.length)} из ${fmtNum(entries.length)} записей · файл data/api-logs.jsonl · автообновление раз в 5 с`
                : 'Логи доступны только при запущенном dev-сервере (API /api/logs)'
            }
          />
          {!available ? (
            <EmptyState
              title="API логов недоступно"
              text={error ? `Не удалось получить журнал: ${error}` : 'Запустите npm run dev — запросы к API будут записываться автоматически.'}
            />
          ) : (
            <>
              <div className="scope-filters logs-filters">
                <div className="logs-filter-block">
                  <span className="select-label">Код ответа</span>
                  <div className="chip-row chip-row-tight">
                    <button
                      type="button"
                      className={`metric-chip ${statusFilter === 'all' ? 'is-active' : ''}`}
                      onClick={() => setStatusFilter('all')}
                    >
                      Все <span className="metric-chip-count">{entries.length}</span>
                    </button>
                    {statusCounts.map(({ code, count }) => (
                      <button
                        key={code}
                        type="button"
                        className={`metric-chip logs-status-chip tone-${statusTone(code)} ${statusFilter === code ? 'is-active' : ''}`}
                        onClick={() => setStatusFilter(code)}
                      >
                        {code} <span className="metric-chip-count">{count}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="logs-filter-block">
                  <span className="select-label">Источник</span>
                  <div className="segmented">
                    <button
                      type="button"
                      className={sourceFilter === 'all' ? 'is-active' : ''}
                      onClick={() => setSourceFilter('all')}
                    >
                      Все
                    </button>
                    <button
                      type="button"
                      className={sourceFilter === 'api' ? 'is-active' : ''}
                      onClick={() => setSourceFilter('api')}
                    >
                      API-запросы
                    </button>
                    <button
                      type="button"
                      className={sourceFilter === 'job' ? 'is-active' : ''}
                      onClick={() => setSourceFilter('job')}
                    >
                      Фон
                    </button>
                  </div>
                </div>
              </div>

              {filtered.length === 0 ? (
                <EmptyState
                  title={entries.length ? 'Записей с такими фильтрами нет' : 'Журнал пока пуст'}
                  text={
                    entries.length
                      ? 'Сбросьте фильтр по коду ответа или источнику.'
                      : 'Выполните синхронизацию или опрос чатов — запросы появятся в журнале с кодами состояния (200, 409, 500 и т.д.).'
                  }
                />
              ) : (
                <div className="table-wrap logs-scroll">
                  <table className="data-table logs-table">
                    <thead>
                      <tr>
                        <th>Время</th>
                        <th>Источник</th>
                        <th>Метод</th>
                        <th>Запрос</th>
                        <th className="num">Код</th>
                        <th>Статус</th>
                        <th className="num">Время, мс</th>
                        <th>Сообщение</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filtered.map((e, idx) => (
                        <tr key={`${e.ts}-${e.path}-${e.method}-${idx}`}>
                          <td className="num nowrap">{fmtDateTime(e.ts)}</td>
                          <td>
                            <span className={`logs-source logs-source-${e.source || 'api'}`}>
                              {e.source === 'job' || e.method === 'JOB' ? 'Фон' : 'API'}
                            </span>
                          </td>
                          <td className="nowrap">{methodLabel(e)}</td>
                          <td className="nowrap"><code className="logs-path">{e.path || '—'}</code></td>
                          <td className="num"><b>{e.status ?? '—'}</b></td>
                          <td>
                            <Badge tone={statusTone(e.status)} dot>{statusLabel(e.status)}</Badge>
                          </td>
                          <td className="num nowrap">
                            {e.durationMs != null ? fmtNum(e.durationMs) : '—'}
                          </td>
                          <td>
                            <span className="logs-message" title={e.message || ''}>{e.message || '—'}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </Card>
      ) : tab === 'uploads' ? (
        <Card className="table-card">
          <CardHeader
            title="Лог загрузок"
            subtitle={
              uploadAvailable
                ? `Показано ${fmtNum(filteredUploads.length)} из ${fmtNum(uploadEntries.length)} записей · файл data/upload-logs.jsonl · автообновление раз в 5 с`
                : 'Лог загрузок доступен только при запущенном dev-сервере (API /api/upload-logs)'
            }
          />
          {!uploadAvailable ? (
            <EmptyState
              title="Лог загрузок недоступен"
              text={uploadError ? `Не удалось получить журнал: ${uploadError}` : 'Запустите npm run dev — загрузки файлов и выгрузки отчётов будут записываться автоматически.'}
            />
          ) : (
            <>
              <div className="scope-filters logs-filters">
                <div className="logs-filter-block">
                  <span className="select-label">Тип операции</span>
                  <div className="segmented">
                    <button type="button" className={uploadKind === 'all' ? 'is-active' : ''} onClick={() => setUploadKind('all')}>
                      Все <span className="logs-tab-count">{uploadCounts.all}</span>
                    </button>
                    <button type="button" className={uploadKind === 'upload' ? 'is-active' : ''} onClick={() => setUploadKind('upload')}>
                      Загрузка данных <span className="logs-tab-count">{uploadCounts.upload}</span>
                    </button>
                    <button type="button" className={uploadKind === 'report' ? 'is-active' : ''} onClick={() => setUploadKind('report')}>
                      Выгрузка отчётов <span className="logs-tab-count">{uploadCounts.report}</span>
                    </button>
                    <button
                      type="button"
                      className={`${uploadKind === 'anomaly' ? 'is-active' : ''} logs-anomaly-tab`}
                      onClick={() => setUploadKind('anomaly')}
                      title="Аномалии 0% выполнения в «Чатах»/МПСП и аномалии загрузки (строки вне периода)"
                    >
                      Аномалии <span className="logs-tab-count">{uploadCounts.anomaly}</span>
                    </button>
                  </div>
                </div>
              </div>

              {filteredUploads.length === 0 ? (
                <EmptyState
                  title={uploadEntries.length ? 'Записей с такими фильтрами нет' : 'Лог загрузок пока пуст'}
                  text={
                    uploadEntries.length
                      ? 'Выберите другой тип операции.'
                      : 'Нажмите «Сбор срезов» в разделе «Чаты», загрузите XML/XLS-файл или сформируйте отчёт — операции появятся здесь. Аномалии 0% выполнения в «Чатах»/МПСП и аномалии загрузки (строки вне периода) подсвечиваются здесь автоматически.'
                  }
                />
              ) : (
                <div className="table-wrap logs-scroll">
                  <table className="data-table logs-table upload-logs-table">
                    <thead>
                      <tr>
                        <th>Время</th>
                        <th>Операция</th>
                        <th>Файл</th>
                        <th className="num">Строк</th>
                        <th>Период / данные</th>
                        <th>Статус</th>
                        <th>Сообщение</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredUploads.map((e, idx) => {
                        const isReport = e.kind === 'report';
                        const isAnomaly = e.kind === 'anomaly';
                        const isUploadAnomaly = isAnomaly && (e.anomalyType === 'upload-outliers' || e.scope === 'upload');
                        const isResolvedAnomaly = isAnomaly && (e.resolved || Number(e.status) < 400);
                        const sizeLabel = fmtBytes(e.size);
                        const rowClass = isAnomaly
                          ? `is-anomaly ${isResolvedAnomaly ? 'is-resolved' : 'is-active'}`
                          : undefined;
                        return (
                          <tr key={`${e.ts}-${e.filename}-${idx}`} className={rowClass}>
                            <td className="num nowrap">{fmtDateTime(e.ts)}</td>
                            <td>
                              <Badge
                                tone={isReport ? 'blue' : (isAnomaly ? (isResolvedAnomaly ? 'green' : 'amber') : 'green')}
                                dot
                              >
                                {isReport
                                  ? 'Выгрузка отчёта'
                                  : isAnomaly
                                    ? (isResolvedAnomaly
                                      ? 'Аномалия устранена'
                                      : (isUploadAnomaly ? 'Аномалия загрузки' : 'Аномалия 0%'))
                                    : 'Загрузка данных'}
                              </Badge>
                            </td>
                            <td>
                              <div className="upload-file-cell">
                                <span className="upload-file-name" title={e.filename || ''}>{e.filename || '—'}</span>
                                {sizeLabel ? <span className="upload-file-meta">{sizeLabel}</span> : null}
                              </div>
                            </td>
                            <td className="num">{e.rows != null ? fmtNum(e.rows) : '—'}</td>
                            <td className="nowrap">{uploadPeriodLabel(e)}</td>
                            <td>
                              <Badge
                                tone={isAnomaly ? (isResolvedAnomaly ? 'green' : 'amber') : statusTone(e.status)}
                                dot
                              >
                                {isAnomaly
                                  ? (isResolvedAnomaly ? 'устранено' : 'аномалия')
                                  : statusLabel(e.status)}
                              </Badge>
                            </td>
                            <td>
                              <span className="logs-message" title={e.message || ''}>{e.message || '—'}</span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </Card>
      ) : tab === 'chat' ? (
        <Card className="table-card">
          <CardHeader
            title="Логи чатов"
            subtitle={
              chatAvailable
                ? `Показано ${fmtNum(filteredChats.length)} из ${fmtNum(chatEntries.length)} записей · файл data/chat-logs.jsonl · автообновление раз в 5 с`
                : 'Логи чатов доступны только при запущенном dev-сервере (API /api/chat-logs)'
            }
          />
          {!chatAvailable ? (
            <EmptyState
              title="Логи чатов недоступны"
              text={chatError ? `Не удалось получить журнал: ${chatError}` : 'Запустите npm run dev — ошибки загрузки истории чатов будут записываться автоматически.'}
            />
          ) : (
            <>
              <div className="scope-filters logs-filters">
                <div className="logs-filter-block">
                  <span className="select-label">Тип ошибки</span>
                  <div className="segmented">
                    <button type="button" className={chatKind === 'all' ? 'is-active' : ''} onClick={() => setChatKind('all')}>
                      Все <span className="logs-tab-count">{chatCounts.all}</span>
                    </button>
                    <button type="button" className={chatKind === 'deleted' ? 'is-active' : ''} onClick={() => setChatKind('deleted')}>
                      Удалённые / недоступные <span className="logs-tab-count">{chatCounts.deleted}</span>
                    </button>
                    <button type="button" className={chatKind === 'error' ? 'is-active' : ''} onClick={() => setChatKind('error')}>
                      Прочие ошибки <span className="logs-tab-count">{chatCounts.error}</span>
                    </button>
                  </div>
                </div>
              </div>

              {filteredChats.length === 0 ? (
                <EmptyState
                  title={chatEntries.length ? 'Записей с такими фильтрами нет' : 'Лог чатов пока пуст'}
                  text={
                    chatEntries.length
                      ? 'Выберите другой тип ошибки.'
                      : 'Ошибки загрузки истории чатов из Saby (Consultation.EventsList), включая удалённые и недоступные чаты, появятся здесь автоматически.'
                  }
                />
              ) : (
                <div className="table-wrap logs-scroll">
                  <table className="data-table logs-table chat-logs-table">
                    <thead>
                      <tr>
                        <th>Время</th>
                        <th>Статус</th>
                        <th>Чат</th>
                        <th>Линия</th>
                        <th className="num">Попыток</th>
                        <th>Сообщение</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredChats.map((e, idx) => {
                        const meta = chatLogKindMeta(e);
                        const uuid = String(e.uuid || '').trim();
                        const href = e.url || (uuid ? `https://online.saby.ru/consultations/${uuid}` : '');
                        const chatLabel = e.chatId ? `#${e.chatId}` : (uuid ? uuid.slice(0, 8) : '—');
                        const attempts = Number(e.attempts) || 1;
                        const lastAttempt = e.lastAttemptAt && e.lastAttemptAt !== e.ts
                          ? ` · последняя попытка ${fmtDateTime(e.lastAttemptAt)}`
                          : '';
                        return (
                          <tr key={`${e.ts}-${uuid || e.chatId || idx}-${idx}`}>
                            <td className="num nowrap">{fmtDateTime(e.ts)}</td>
                            <td>
                              <Badge tone={meta.tone} dot>{meta.label}</Badge>
                            </td>
                            <td>
                              <div className="upload-file-cell">
                                {href ? (
                                  <a
                                    className="chat-id-link upload-file-name"
                                    href={href}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    title={`Открыть чат в Saby: ${href}`}
                                  >
                                    {chatLabel}
                                  </a>
                                ) : (
                                  <span className="upload-file-name">{chatLabel}</span>
                                )}
                                {uuid ? <span className="upload-file-meta">{uuid}</span> : null}
                              </div>
                            </td>
                            <td className="nowrap">{e.lineName || e.lineKey || '—'}</td>
                            <td className="num" title={`Попыток загрузки истории: ${attempts}${lastAttempt}`}>
                              {fmtNum(attempts)}
                            </td>
                            <td>
                              <span className="logs-message" title={e.message || ''}>{e.message || '—'}</span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </Card>
      ) : (
        <>
          <Card className="table-card logs-mpsp-card">
            <CardHeader
              title="Выгрузка данных МПСП"
              subtitle={mpspKpiLoaded
                ? `KPI-снимок от ${fmtDateTime(mpspKpi.fetchedAt)} · файлы data/kpi/latest.json и data/history/mpsp/<день>.json · снимков МПСП: ${fmtNum(mpspDays.length)}`
                : 'Данные о выгрузке МПСП появятся после синхронизации KPI и фиксации закрытого дня'}
            />
            {!mpspKpiLoaded ? (
              <EmptyState
                title="Нет данных о выгрузке МПСП"
                text="Выполните npm run kpi:sync или дождитесь фоновой синхронизации KPI — сведения о выгрузке появятся здесь."
              />
            ) : (
              <>
                <div className="logs-mpsp-summary">
                  <div className="logs-mpsp-stat">
                    <span>KPI-схема</span>
                    <b>{mpspKpi.schemeId || 4893}</b>
                  </div>
                  <div className="logs-mpsp-stat">
                    <span>Период KPI</span>
                    <b>
                      {mpspKpi.period
                        ? `${fmtDate(mpspKpi.period.dateStart)} — ${fmtDate(mpspKpi.period.dateEnd)}`
                        : '—'}
                    </b>
                  </div>
                  <div className="logs-mpsp-stat">
                    <span>Групп 1л ЭДО</span>
                    <b>{fmtNum(mpspKpi.groups?.length || 0)}</b>
                  </div>
                  <div className="logs-mpsp-stat">
                    <span>Сотрудников с KPI</span>
                    <b>{fmtNum(mpspKpi.employees?.length || 0)}</b>
                  </div>
                  <div className="logs-mpsp-stat">
                    <span>FG ≥ 90 / частично / ниже</span>
                    <b>
                      {`${fmtNum(mpspKpi.stats?.fg?.met ?? 0)} / ${fmtNum(mpspKpi.stats?.fg?.partial ?? 0)} / ${fmtNum(mpspKpi.stats?.fg?.below ?? 0)} из ${fmtNum(mpspKpi.stats?.fg?.count ?? 0)}`}
                    </b>
                  </div>
                  <div className="logs-mpsp-stat">
                    <span>CSAT ≥ 4,5</span>
                    <b>
                      {`${fmtNum(mpspKpi.stats?.csat?.met ?? 0)} из ${fmtNum(mpspKpi.stats?.csat?.count ?? 0)}`}
                    </b>
                  </div>
                  <div className="logs-mpsp-stat">
                    <span>Проблемных аудитов FG</span>
                    <b>{fmtNum(mpspDetailTotals.audits)}</b>
                  </div>
                  <div className="logs-mpsp-stat">
                    <span>Низких оценок CSAT / со ссылкой на чат</span>
                    <b>{`${fmtNum(mpspDetailTotals.lowRatings)} / ${fmtNum(mpspDetailTotals.ratedChats)}`}</b>
                  </div>
                </div>
                {mpspGroupStats.length ? (
                  <div className="table-wrap">
                    <table className="data-table logs-table">
                      <thead>
                        <tr>
                          <th>Группа 1л ЭДО</th>
                          <th>ID корня KPI</th>
                          <th className="num">Сотрудников</th>
                          <th className="num">FG ≥ 90</th>
                          <th className="num">FG 80–90</th>
                          <th className="num">FG &lt; 80</th>
                          <th className="num">CSAT ≥ 4,5</th>
                        </tr>
                      </thead>
                      <tbody>
                        {mpspGroupStats.map((group) => (
                          <tr key={group.id || group.name}>
                            <td>{group.name}</td>
                            <td className="nowrap"><code className="logs-path">{group.id || '—'}</code></td>
                            <td className="num">{fmtNum(group.employees)}</td>
                            <td className="num">{fmtNum(group.fgMet)} из {fmtNum(group.fgCount)}</td>
                            <td className="num">{fmtNum(group.fgPartial)}</td>
                            <td className="num">{fmtNum(Math.max(0, group.fgCount - group.fgMet - group.fgPartial))}</td>
                            <td className="num">{fmtNum(group.csatMet)} из {fmtNum(group.csatCount)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}
              </>
            )}
          </Card>

          <Card className="table-card logs-mpsp-card">
            <CardHeader
              title="Зафиксированные снимки МПСП"
              subtitle={`Снимки закрытых дней · schemaVersion ${mpspDays[0]?.[1]?.schemaVersion ?? '—'} · файл data/history/mpsp/<YYYY-MM-DD>.json`}
            />
            {mpspDays.length === 0 ? (
              <EmptyState
                title="Снимков МПСП пока нет"
                text="Снимок создаётся после закрытия дня, когда есть тайминги чатов и KPI-снимок FG/CSAT."
              />
            ) : (
              <div className="table-wrap logs-scroll">
                <table className="data-table logs-table">
                  <thead>
                    <tr>
                      <th>День</th>
                      <th>Время фиксации</th>
                      <th>Период KPI</th>
                      <th>KPI-схема</th>
                      <th className="num">Групп</th>
                      <th className="num">Сотрудников</th>
                      <th className="num">Итог МПСП</th>
                      <th>Покрытие дня</th>
                      <th>Флаг</th>
                    </tr>
                  </thead>
                  <tbody>
                    {mpspDays.map(([day, snap]) => (
                      <tr key={day}>
                        <td className="nowrap"><b>{fmtDate(day)}</b></td>
                        <td className="num nowrap">{snap.fixedAt ? fmtDateTime(snap.fixedAt) : '—'}</td>
                        <td className="nowrap">
                          {snap.kpi?.period
                            ? `${fmtDate(snap.kpi.period.dateStart)} — ${fmtDate(snap.kpi.period.dateEnd)}`
                            : '—'}
                        </td>
                        <td className="nowrap">
                          {snap.kpi?.schemeId || 4893}
                          {snap.kpi?.groups?.length ? ` · ${snap.kpi.groups.length} гр.` : ''}
                        </td>
                        <td className="num">{fmtNum(Object.keys(snap.groups || {}).length)}</td>
                        <td className="num">{fmtNum(snap.employees?.length ?? snap.kpi?.employees?.length ?? 0)}</td>
                        <td className="num"><b>{String(snap.total ?? '—').replace('.', ',')}%</b></td>
                        <td>{MPSP_COVERAGE_LABEL[snap.coverage?.status] || snap.coverage?.status || '—'}</td>
                        <td>
                          {snap.backfilled
                            ? <Badge tone="blue" dot>бэкфилл</Badge>
                            : <Badge tone="green" dot>по закрытию</Badge>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}

      <div className="page-note">
        <ScrollText size={14} />
        В «Журнал запросов» попадают POST-запросы обновления данных (/api/sync, /api/saby/refresh, /api/chats/refresh),
        любые неуспешные ответы API (4xx/5xx) и итоги фоновых заданий. Во вкладку «Лог загрузок» записываются
        загрузки исторических данных (XML/XLS/XLSX) и выгрузки отчётов из окна «Сбор срезов», во вкладку
        «Логи чатов» — ошибки загрузки истории чатов (включая удалённые и недоступные чаты), а во вкладку
        «Выгрузка МПСП» — сведения о KPI-снимке и зафиксированных снимках закрытых дней.
      </div>
    </div>
  );
}
