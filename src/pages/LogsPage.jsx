import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, ScrollText } from 'lucide-react';
import { Badge, Card, CardHeader, EmptyState, PageHeader } from '../components/ui';
import { fmtDateTime, fmtNum } from '../lib/format';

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

export default function LogsPage() {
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
    const counts = { all: uploadEntries.length, upload: 0, report: 0 };
    for (const e of uploadEntries) {
      if (e.kind === 'report') counts.report += 1;
      else counts.upload += 1;
    }
    return counts;
  }, [uploadEntries]);

  const filteredUploads = useMemo(() => uploadEntries.filter((e) => {
    if (uploadKind === 'upload') return e.kind !== 'report';
    if (uploadKind === 'report') return e.kind === 'report';
    return true;
  }), [uploadEntries, uploadKind]);

  const refreshActive = () => (tab === 'uploads' ? loadUploads() : loadLogs());

  return (
    <div className="page logs-page">
      <PageHeader
        title="Логи API"
        subtitle="Запросы по обновлению данных и фоновые задания, а также история загрузок файлов и выгрузок отчётов"
        actions={
          <button
            type="button"
            className="btn-ghost"
            onClick={refreshActive}
            disabled={loading || uploadLoading}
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
      ) : (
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
                  </div>
                </div>
              </div>

              {filteredUploads.length === 0 ? (
                <EmptyState
                  title={uploadEntries.length ? 'Записей с такими фильтрами нет' : 'Лог загрузок пока пуст'}
                  text={
                    uploadEntries.length
                      ? 'Выберите другой тип операции.'
                      : 'Нажмите «Сбор срезов» в разделе «Чаты», загрузите XML/XLS-файл или сформируйте отчёт — операции появятся здесь.'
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
                        const sizeLabel = fmtBytes(e.size);
                        return (
                          <tr key={`${e.ts}-${e.filename}-${idx}`}>
                            <td className="num nowrap">{fmtDateTime(e.ts)}</td>
                            <td>
                              <Badge tone={isReport ? 'blue' : 'green'} dot>
                                {isReport ? 'Выгрузка отчёта' : 'Загрузка данных'}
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
                              <Badge tone={statusTone(e.status)} dot>{statusLabel(e.status)}</Badge>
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
      )}

      <div className="page-note">
        <ScrollText size={14} />
        В «Журнал запросов» попадают POST-запросы обновления данных (/api/sync, /api/saby/refresh, /api/chats/refresh),
        любые неуспешные ответы API (4xx/5xx) и итоги фоновых заданий. Во вкладку «Лог загрузок» записываются
        загрузки исторических данных (XML/XLS/XLSX) и выгрузки отчётов из окна «Сбор срезов».
      </div>
    </div>
  );
}
