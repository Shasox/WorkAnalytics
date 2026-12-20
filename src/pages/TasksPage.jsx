import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Info,
  Link2,
  ListChecks,
  Loader2,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { Badge, Card, EmptyState, PageHeader, ProgressBar } from '../components/ui';
import ChatOpenLink from '../components/ChatOpenLink';
import NegativityReport, { RegulationReference } from '../components/NegativityReport';
import { fmtDateTime, fmtDayLabel, fmtDuration, fmtNum } from '../lib/format';
import { getOverviewLineByChatKey } from '../lib/overviewScope';

const LONG_THRESHOLD_SEC = 20 * 60;

const SEVERITY_TONE = {
  high: 'red',
  medium: 'orange',
  low: 'blue',
  none: 'green',
};

const CHAT_STATUS = {
  closed: { label: 'Завершён', tone: 'green' },
  transferred: { label: 'Передан', tone: 'orange' },
  link: { label: 'По ссылке', tone: 'neutral' },
};

const TASK_STATUS = {
  running: { label: 'Выполняется', tone: 'blue' },
  done: { label: 'Готово', tone: 'green' },
  partial: { label: 'Частично', tone: 'amber' },
  error: { label: 'Ошибка', tone: 'red' },
};

function downloadUrl(relPath) {
  return `/api/tasks/download?file=${encodeURIComponent(relPath || '')}`;
}

function toTaskSummary(task) {
  if (!task) return null;
  return {
    id: task.id,
    type: task.type,
    title: task.title,
    createdAt: task.createdAt,
    finishedAt: task.finishedAt || null,
    status: task.status,
    params: task.params || {},
    progress: task.progress || null,
    totals: task.totals || null,
    error: task.error || null,
    itemsCount: Array.isArray(task.items) ? task.items.length : 0,
  };
}

function CopyPathButton({ text, label = 'Копировать путь' }) {
  const [copied, setCopied] = useState(false);
  if (!text) return null;
  const copy = async (e) => {
    e?.stopPropagation?.();
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
      } catch { /* ignore */ }
    }
  };
  return (
    <button type="button" className="btn-ghost tasks-copy-btn" onClick={copy} title={text}>
      {copied ? <CheckCircle2 size={13} /> : <Copy size={13} />}
      {copied ? 'Скопировано' : label}
    </button>
  );
}

function buildDatasetInfo(dataset) {
  const chats = dataset?.chats || {};
  const lines = [];
  if (chats.line || Array.isArray(chats.chatTimings)) {
    lines.push({
      key: chats.line?.key || chats.line?.folder || 'channel,334073',
      name: chats.line?.name || '1-я линия ЭДО',
      timings: Array.isArray(chats.chatTimings) ? chats.chatTimings : [],
    });
  }
  for (const [key, value] of Object.entries(chats.byLine || {})) {
    lines.push({
      key,
      name: value?.line?.name || key,
      timings: Array.isArray(value?.chatTimings) ? value.chatTimings : [],
    });
  }
  const daySet = new Set();
  for (const line of lines) {
    for (const t of line.timings) {
      if (t?.day) daySet.add(String(t.day));
    }
  }
  return { lines, days: [...daySet].sort((a, b) => b.localeCompare(a)) };
}

function countLongChats(dataset, day, lineKey) {
  const info = buildDatasetInfo(dataset);
  const lines = info.lines.filter((l) => lineKey === 'all' || l.key === lineKey);
  const best = new Map();
  let segments = 0;
  for (const line of lines) {
    for (const t of line.timings) {
      if (!t?.uuid) continue;
      if (day && String(t.day || '') !== String(day)) continue;
      const sec = Number(t.solutionSec);
      if (!Number.isFinite(sec) || sec <= LONG_THRESHOLD_SEC) continue;
      segments += 1;
      const prev = best.get(String(t.uuid));
      if (!prev || sec > prev) best.set(String(t.uuid), sec);
    }
  }
  return { chats: best.size, segments };
}

function EventsTable({ events = [], collapsed = false }) {
  if (collapsed) return null;
  if (!events.length) {
    return <EmptyState title="Событий нет" text="В консультации не найдено событий для отображения." />;
  }
  return (
    <div className="table-wrap tasks-events-wrap">
      <table className="data-table tasks-events-table">
        <thead>
          <tr>
            <th className="num">№</th>
            <th>Время</th>
            <th>Тип события</th>
            <th>Автор</th>
            <th>Роль</th>
            <th>Подразделение / линия</th>
            <th>Текст сообщения / вложения</th>
            <th>Детали</th>
          </tr>
        </thead>
        <tbody>
          {events.map((ev) => {
            const tone = ev.role === 'Клиент' ? 'blue'
              : ev.role === 'Оператор' ? 'violet'
                : ev.role === 'Бот' ? 'amber'
                  : 'neutral';
            return (
              <tr key={`${ev.index}-${ev.time}`}>
                <td className="num muted">{ev.index}</td>
                <td className="nowrap">
                  <div><b>{String(ev.time || '').slice(0, 8) || '—'}</b></div>
                  <div className="tasks-cell-sub">{String(ev.date || '').slice(5)}</div>
                </td>
                <td>
                  <Badge tone={tone}>{ev.typeLabel || 'Событие'}</Badge>
                </td>
                <td>
                  <div className="tasks-event-author">{ev.author || '—'}</div>
                </td>
                <td className="nowrap">{ev.role || '—'}</td>
                <td>
                  <div className="tasks-event-place">{ev.place || '—'}</div>
                </td>
                <td>
                  {ev.text ? <div className="tasks-event-text">{ev.text}</div> : null}
                  {ev.filesText ? (
                    <div className="tasks-event-files">
                      <FileText size={12} /> {ev.filesText}
                    </div>
                  ) : null}
                  {!ev.text && !ev.filesText ? <span className="muted">—</span> : null}
                </td>
                <td>
                  {ev.details ? (
                    <details className="tasks-event-details">
                      <summary>Показать</summary>
                      <div>{ev.details}</div>
                    </details>
                  ) : <span className="muted">—</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ChatMeta({ item }) {
  const status = CHAT_STATUS[item.status] || { label: item.status || '—', tone: 'neutral' };
  const fields = [
    ['Клиент', item.client || '—'],
    ['Контрагент', item.counterparty || '—'],
    ['Оператор', item.operatorName ? `${item.operatorName}${item.operatorDept ? ` · ${item.operatorDept}` : ''}` : 'Не определён'],
    ['Линия / канал', [item.lineName, item.channel].filter(Boolean).join(' · ') || '—'],
    ['Реакция', fmtDuration(item.reactionSec)],
    ['Время решения', fmtDuration(item.solutionSec)],
    ['Итераций', item.iterationsCount != null ? `${item.iterationsCount}${item.iterationSec != null ? ` · средняя ${fmtDuration(item.iterationSec)}` : ''}` : '—'],
    ['Ждали клиента', Number(item.autoReplyCount) > 0 ? `×${item.autoReplyCount} (сервисное «Жду вашу обратную связь»)` : 'нет'],
  ];
  return (
    <div className="tasks-chat-meta">
      {fields.map(([label, value]) => (
        <div className="tasks-chat-meta-item" key={label}>
          <span>{label}</span>
          <b>{value}</b>
        </div>
      ))}
      <div className="tasks-chat-meta-item">
        <span>Статус</span>
        <div className="tasks-row-badges">
          <Badge tone={status.tone} dot>{status.label}</Badge>
          {item.noReply ? <Badge tone="red" dot>Не ответил</Badge> : null}
          {item.resumed ? <Badge tone="orange" dot>Возобновлён</Badge> : null}
        </div>
      </div>
      <div className="tasks-chat-meta-item is-wide">
        <span>Ссылка на консультацию</span>
        {item.sourceUrl ? (
          <ChatOpenLink className="tasks-source-link" href={item.sourceUrl} target="_blank" rel="noreferrer">
            {item.sourceUrl} <ExternalLink size={12} />
          </ChatOpenLink>
        ) : <b>—</b>}
      </div>
    </div>
  );
}

function LongChatsAnalysis({ items, filter, setFilter, search, setSearch, expanded, toggleExpand, totals }) {
  const counts = useMemo(() => ({
    all: items.length,
    negative: items.filter((i) => i.negativity?.negative).length,
    requires: items.filter((i) => i.negativity?.requiresTask).length,
    none: items.filter((i) => i.negativity && !i.negativity.negative).length,
    auto: items.filter((i) => Number(i.negativity?.autoReplyCount || i.autoReplyCount) > 0).length,
    forbidden: items.filter((i) => Number(i.negativity?.operatorChecks?.forbidden?.total) > 0).length,
    errors: items.filter((i) => i.error).length,
  }), [items]);

  const filtered = useMemo(() => {
    let list = items;
    if (filter === 'negative') list = list.filter((i) => i.negativity?.negative);
    else if (filter === 'requires') list = list.filter((i) => i.negativity?.requiresTask);
    else if (filter === 'none') list = list.filter((i) => i.negativity && !i.negativity.negative);
    else if (filter === 'auto') list = list.filter((i) => Number(i.negativity?.autoReplyCount || i.autoReplyCount) > 0);
    else if (filter === 'forbidden') list = list.filter((i) => Number(i.negativity?.operatorChecks?.forbidden?.total) > 0);
    else if (filter === 'errors') list = list.filter((i) => i.error);
    const q = search.trim().toLowerCase();
    if (q) {
      list = list.filter((i) => [
        i.id, i.uuid, i.operatorName, i.operatorDept, i.client, i.counterparty, i.lineName,
      ].join(' ').toLowerCase().includes(q));
    }
    return list;
  }, [items, filter, search]);

  const filterDefs = [
    { id: 'all', label: 'Все чаты', count: counts.all },
    { id: 'negative', label: 'С негативом', count: counts.negative },
    { id: 'requires', label: 'Требует «Обработка негатива»', count: counts.requires },
    { id: 'none', label: 'Без негатива', count: counts.none },
    { id: 'auto', label: 'Ждали клиента', count: counts.auto },
    { id: 'forbidden', label: 'Фразы оператора', count: counts.forbidden },
    ...(counts.errors ? [{ id: 'errors', label: 'Ошибки', count: counts.errors }] : []),
  ];

  return (
    <>
      <div className="tasks-filter-bar">
        <div className="tasks-filter-chips">
          {filterDefs.map((f) => (
            <button
              key={f.id}
              type="button"
              className={`tasks-filter-chip ${filter === f.id ? 'is-active' : ''}`}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
              <b>{f.count}</b>
            </button>
          ))}
        </div>
        <label className="tasks-search">
          <Search size={14} />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Поиск: чат, оператор, клиент…"
          />
        </label>
      </div>
      {!filtered.length ? (
        <EmptyState
          title="Нет чатов по выбранному фильтру"
          text={`Измените фильтр или поисковый запрос. Всего чатов в задаче: ${fmtNum(items.length)}.`}
        />
      ) : (
        <div className="table-wrap tasks-chats-wrap">
          <table className="data-table tasks-chats-table">
            <thead>
              <tr>
                <th className="tasks-col-toggle" aria-label="Развернуть" />
                <th>Чат / линия</th>
                <th>Оператор</th>
                <th>Клиент</th>
                <th className="num">Решение</th>
                <th>Негатив</th>
                <th>Обработка негатива</th>
                <th>Файлы</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((item) => {
                const neg = item.negativity;
                const isOpen = expanded.has(item.key);
                const status = CHAT_STATUS[item.status] || null;
                const autoCount = Number(neg?.autoReplyCount || item.autoReplyCount) || 0;
                return (
                  <Fragment key={item.key}>
                    <tr
                      className={`tasks-chat-row ${isOpen ? 'is-open' : ''}`}
                      onClick={() => toggleExpand(item.key)}
                    >
                      <td>
                        <button
                          type="button"
                          className="tasks-expand-btn"
                          aria-expanded={isOpen}
                          aria-label={isOpen ? 'Свернуть разбор чата' : 'Разобрать чат'}
                          onClick={(e) => { e.stopPropagation(); toggleExpand(item.key); }}
                        >
                          {isOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                        </button>
                      </td>
                      <td>
                        <div className="tasks-chat-main">
                          <b>#{item.id || String(item.uuid || '').slice(0, 8)}</b>
                          <span className="tasks-uuid" title={item.uuid}>{String(item.uuid || '').slice(0, 8)}…</span>
                        </div>
                        <div className="tasks-cell-sub">
                          {item.lineName || '—'}{item.day ? ` · ${item.day}` : ''}
                        </div>
                      </td>
                      <td>
                        <div className="tasks-person">
                          <b>{item.operatorName || 'Не определён'}</b>
                          {item.operatorDept ? <span>{item.operatorDept}</span> : null}
                        </div>
                      </td>
                      <td>
                        <div className="tasks-person">
                          <b>{item.client || '—'}</b>
                          {item.counterparty ? <span>{item.counterparty}</span> : null}
                        </div>
                      </td>
                      <td className="num">
                        <div className="tasks-duration">
                          {item.error ? '—' : fmtDuration(item.solutionSec)}
                        </div>
                        <div className="tasks-row-badges is-end">
                          {status && item.status !== 'link' ? <Badge tone={status.tone} dot>{status.label}</Badge> : null}
                          {autoCount > 0 ? <Badge tone="blue" dot>Ждали клиента{autoCount > 1 ? ` ×${autoCount}` : ''}</Badge> : null}
                          {item.noReply ? <Badge tone="red" dot>Не ответил</Badge> : null}
                          {item.resumed ? <Badge tone="orange" dot>Возобновлён</Badge> : null}
                        </div>
                      </td>
                      <td>
                        {item.error ? (
                          <Badge tone="red" dot>Ошибка</Badge>
                        ) : neg?.negative ? (
                          <>
                            <Badge tone={SEVERITY_TONE[neg.severity] || 'neutral'} dot>
                              {neg.severityLabel} · признаков: {neg.signs?.length || 0}
                            </Badge>
                            <div className="tasks-cell-sub">
                              {(neg.signs || []).slice(0, 2).map((s) => s.label).join(', ')}
                              {(neg.signs?.length || 0) > 2 ? '…' : ''}
                            </div>
                          </>
                        ) : (
                          <Badge tone="green" dot>Без негатива</Badge>
                        )}
                      </td>
                      <td>
                        {item.error ? (
                          <span className="muted">—</span>
                        ) : neg?.requiresTask ? (
                          <>
                            <Badge tone="red" dot>Требуется</Badge>
                            {neg.firstLineException?.applies ? (
                              <div className="tasks-cell-sub">проверьте исключение 2-й линии</div>
                            ) : null}
                            <div className="tasks-cell-sub">задача «Обработка негатива»</div>
                          </>
                        ) : (
                          <>
                            <Badge tone="green" dot>Не требуется</Badge>
                            {Number(neg?.operatorChecks?.forbidden?.total) > 0 ? (
                              <div className="tasks-cell-sub">фразы оператора: {neg.operatorChecks.forbidden.total}</div>
                            ) : null}
                          </>
                        )}
                      </td>
                      <td className="tasks-files-cell">
                        {item.files ? (
                          <div className="tasks-file-links">
                            <a
                              href={downloadUrl(item.files.xlsxRel)}
                              className="tasks-file-chip"
                              title={`Скачать ${item.files.xlsx}`}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <FileSpreadsheet size={14} /> XLSX
                            </a>
                            <a
                              href={downloadUrl(item.files.csvRel)}
                              className="tasks-file-chip"
                              title={`Скачать ${item.files.csv}`}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <FileText size={14} /> CSV
                            </a>
                          </div>
                        ) : <span className="muted">—</span>}
                      </td>
                    </tr>
                    {isOpen ? (
                      <tr className="tasks-expanded-row">
                        <td colSpan={8}>
                          {item.error ? (
                            <div className="tasks-inline-error">
                              <AlertTriangle size={15} />
                              <div>
                                <b>Не удалось получить события чата.</b>
                                <div>{item.error}</div>
                              </div>
                            </div>
                          ) : (
                            <NegativityReport item={item} compact />
                          )}
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {filtered.length ? (
        <div className="tasks-table-note">
          Показано чатов: {fmtNum(filtered.length)} из {fmtNum(items.length)} · нажмите на строку, чтобы раскрыть разбор
          и рекомендованные фразы{filter === 'all' && items.length ? '' : ` · всего негативных: ${counts.negative}, требуют задачи: ${counts.requires}`}.
        </div>
      ) : null}
    </>
  );
}

export default function TasksPage({ dataset }) {
  const [tasks, setTasks] = useState([]);
  const [job, setJob] = useState(null);
  const [currentTaskId, setCurrentTaskId] = useState(null);
  const [currentTask, setCurrentTask] = useState(null);
  const [loadingTask, setLoadingTask] = useState(false);
  const [pageError, setPageError] = useState('');
  const [day, setDay] = useState('');
  const [lineKey, setLineKey] = useState('all');
  const [linkInput, setLinkInput] = useState('');
  const [linkLoading, setLinkLoading] = useState(false);
  const [linkError, setLinkError] = useState('');
  const [startError, setStartError] = useState('');
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState(() => new Set());
  const [eventsOpen, setEventsOpen] = useState(true);
  const [showReference, setShowReference] = useState(true);

  const currentTaskIdRef = useRef(null);
  const datasetInfo = useMemo(() => buildDatasetInfo(dataset), [dataset]);
  const availableDays = datasetInfo.days;
  const selectedDay = day && availableDays.includes(day) ? day : (availableDays[0] || '');
  const preview = useMemo(
    () => countLongChats(dataset, selectedDay, lineKey),
    [dataset, selectedDay, lineKey],
  );

  const selectTask = useCallback(async (id) => {
    if (!id) return;
    currentTaskIdRef.current = id;
    setCurrentTaskId(id);
    setLoadingTask(true);
    try {
      const res = await fetch(`/api/tasks/task?id=${encodeURIComponent(id)}`, { cache: 'no-store' });
      const json = await res.json().catch(() => ({ ok: false, error: 'Некорректный ответ сервера' }));
      if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setCurrentTask(json.task || null);
      setFilter('all');
      setSearch('');
      setExpanded(new Set());
      setEventsOpen(true);
      setPageError('');
    } catch (err) {
      setPageError(`Не удалось загрузить задачу: ${err.message}`);
    } finally {
      setLoadingTask(false);
    }
  }, []);

  const refreshTasks = useCallback(async (preferId = null) => {
    try {
      const res = await fetch('/api/tasks', { cache: 'no-store' });
      const json = await res.json().catch(() => ({ ok: false, error: 'Некорректный ответ сервера' }));
      if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
      const list = Array.isArray(json.tasks) ? json.tasks : [];
      setTasks(list);
      if (json.status) setJob({ ...json.status, available: true });
      setPageError('');
      const targetId = preferId || currentTaskIdRef.current || list[0]?.id || null;
      if (preferId || !currentTaskIdRef.current) {
        if (targetId) await selectTask(targetId);
      } else if (currentTaskIdRef.current && list.some((t) => t.id === currentTaskIdRef.current)) {
        // задача могла обновиться (например, фоновая) — перечитываем детали
        await selectTask(currentTaskIdRef.current);
      }
      return list;
    } catch (err) {
      setPageError(`Не удалось загрузить список задач: ${err.message}`);
      return [];
    }
  }, [selectTask]);

  useEffect(() => {
    refreshTasks();
  }, [refreshTasks]);

  useEffect(() => {
    if (!job?.running) return undefined;
    let cancelled = false;
    let finished = false;
    let timer = null;
    const tick = async () => {
      if (cancelled || finished) return;
      try {
        const res = await fetch('/api/tasks/status', { cache: 'no-store' });
        const status = await res.json();
        if (cancelled || finished) return;
        setJob({ ...status, available: true });
        if (!status.running) {
          finished = true;
          if (timer) clearInterval(timer);
          await refreshTasks(status.taskId || null);
        }
      } catch { /* следующий тик */ }
    };
    timer = setInterval(tick, 1200);
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [job?.running, refreshTasks]);

  const startLongChats = async () => {
    setStartError('');
    try {
      const res = await fetch('/api/tasks/long-chats', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ day: selectedDay, lineKey }),
      });
      const json = await res.json().catch(() => ({ ok: false, error: 'Некорректный ответ сервера' }));
      if (!res.ok || !json.ok) {
        if (res.status === 409 && json.taskId) {
          setJob({ ...json, available: true });
          return;
        }
        throw new Error(json.error || `HTTP ${res.status}`);
      }
      currentTaskIdRef.current = null;
      setCurrentTaskId(null);
      setCurrentTask(null);
      setJob({ ...json.status, running: true, available: true });
    } catch (err) {
      setStartError(err.message);
    }
  };

  const startLinkAnalysis = async (e) => {
    e?.preventDefault?.();
    const input = linkInput.trim();
    if (!input) {
      setLinkError('Вставьте ссылку на чат или UUID консультации.');
      return;
    }
    setLinkLoading(true);
    setLinkError('');
    try {
      const res = await fetch('/api/tasks/chat-link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input }),
      });
      const json = await res.json().catch(() => ({ ok: false, error: 'Некорректный ответ сервера' }));
      if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
      const task = json.task;
      if (task) {
        currentTaskIdRef.current = task.id;
        setCurrentTaskId(task.id);
        setCurrentTask(task);
        setFilter('all');
        setSearch('');
        setExpanded(new Set());
        setEventsOpen(true);
        const summary = toTaskSummary(task);
        setTasks((prev) => [summary, ...prev.filter((t) => t.id !== task.id)]);
        setLinkInput('');
        // Сразу показываем результат проверки на негатив
        setTimeout(() => {
          document.getElementById('tasks-negativity')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 240);
      }
    } catch (err) {
      setLinkError(err.message);
    } finally {
      setLinkLoading(false);
    }
  };

  const selectTaskById = (id) => {
    if (!id) return;
    selectTask(id);
  };

  const toggleExpand = (key) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const items = currentTask?.items || [];
  const totals = currentTask?.totals || {};
  const isLinkTask = currentTask?.type === 'chat-link';
  const linkItem = isLinkTask ? items[0] : null;
  const isJobRunning = Boolean(job?.running);
  const jobDone = Number(job?.progress?.done) || 0;
  const jobTotal = Number(job?.progress?.total) || 0;
  const jobPct = jobTotal > 0 ? Math.min(100, (jobDone / jobTotal) * 100) : 0;
  const jobIsAnother = isJobRunning && job?.taskId && job.taskId !== currentTaskId;
  const taskFolder = currentTask?.exportDir || items.find((i) => i.files?.dir)?.files?.dir || '';
  const linkEventsCount = linkItem?.domainStats?.all ?? linkItem?.events?.length ?? 0;

  const negBanner = (() => {
    if (!currentTask) return null;
    const totalChats = Number(totals.total) || items.length;
    const analyzed = Number(totals.analyzed) || items.filter((i) => !i.error && i.negativity).length;
    const negative = Number(totals.negative) || 0;
    const requires = Number(totals.requiresTask) || 0;
    const auto = Number(totals.autoReply) || 0;
    const forbidden = Number(totals.forbiddenChats) || 0;
    if (negative > 0) {
      return {
        tone: 'negative',
        icon: ShieldAlert,
        text: `Негатив выявлен: ${negative} из ${analyzed || totalChats} чатов (высокий — ${totals.high || 0}, средний — ${totals.medium || 0}, низкий — ${totals.low || 0}). Требуют задачи «Обработка негатива»: ${requires}.`,
        note: 'При любом проявлении негатива оформите связанную задачу «Обработка негатива» из обращения; при эскалации на 2-ю линию с негативом на функционал сотрудник 1-й линии задачу не фиксирует.',
        chips: [
          auto ? `Ждали клиента: ${auto}` : null,
          forbidden ? `Фразы оператора: ${forbidden} чатов` : null,
        ].filter(Boolean),
      };
    }
    return {
      tone: 'clean',
      icon: ShieldCheck,
      text: `Явных признаков негатива не выявлено${analyzed || totalChats ? ` (чатов: ${analyzed || totalChats})` : ''}.`,
      note: 'Проверьте наблюдения по чатам: длительные итерации, ожидание клиента и формулировки оператора помогают предупредить жалобу.',
      chips: [
        auto ? `Ждали клиента: ${auto}` : null,
        forbidden ? `Фразы оператора: ${forbidden} чатов` : null,
      ].filter(Boolean),
    };
  })();
  const NegBannerIcon = negBanner?.icon || Info;

  return (
    <div className="page tasks-page">
      <PageHeader
        eyebrow="Задачи"
        title="Негативы"
        subtitle="Анализ длительных чатов (> 20 минут) и проверка чата на негатив по ссылке; выгрузка событий и обработка негатива по регламентам компании и общемировым практикам"
      />

      {pageError ? (
        <div className="tasks-alert is-error" role="alert">
          <AlertTriangle size={15} />
          <span>{pageError}</span>
        </div>
      ) : null}

      <div className="tasks-launch-grid">
        <Card className="tasks-launch-card">
          <div className="tasks-card-head">
            <span className="tasks-card-icon is-violet"><ListChecks size={19} /></span>
            <div>
              <h3 className="card-title">Проанализировать длительные чаты</h3>
              <p className="card-subtitle">
                Чаты с временем решения более 20 минут: события каждого чата выгружаются отдельными XLSX и CSV,
                затем формируется оценка негатива.
              </p>
            </div>
          </div>
          <div className="tasks-controls">
            <label className="select-wrap">
              <span className="select-label">День</span>
              <select
                className="select"
                value={selectedDay}
                onChange={(e) => setDay(e.target.value)}
                disabled={!availableDays.length || isJobRunning}
              >
                {availableDays.length ? availableDays.map((d) => (
                  <option key={d} value={d}>{fmtDayLabel(d)}</option>
                )) : <option value="">Нет данных чатов</option>}
              </select>
            </label>
            <label className="select-wrap">
              <span className="select-label">Линия</span>
              <select
                className="select"
                value={lineKey}
                onChange={(e) => setLineKey(e.target.value)}
                disabled={isJobRunning}
              >
                <option value="all">Все чатовые линии</option>
                {datasetInfo.lines.map((line) => (
                  <option key={line.key} value={line.key}>
                    {getOverviewLineByChatKey(line.key)?.label || line.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="tasks-preview">
              <span className="select-label">Найдено</span>
              <div className="tasks-preview-value">
                <b>{fmtNum(preview.chats)}</b> чатов
                <span> &gt; 20 мин</span>
              </div>
              {preview.segments !== preview.chats ? (
                <span className="tasks-preview-sub">сегментов операторов: {fmtNum(preview.segments)}</span>
              ) : (
                <span className="tasks-preview-sub">порог: решение больше 1200 с</span>
              )}
            </div>
            <button
              type="button"
              className="btn-primary tasks-run-btn"
              onClick={startLongChats}
              disabled={isJobRunning || !selectedDay}
              title={!selectedDay ? 'Нет данных о чатах за доступные дни' : undefined}
            >
              {isJobRunning ? <Loader2 size={15} className="spin" /> : <Play size={15} />}
              {isJobRunning ? 'Анализ выполняется…' : 'Проанализировать длительные чаты'}
            </button>
          </div>
          {startError ? (
            <div className="tasks-alert is-error" role="alert">
              <AlertTriangle size={15} />
              <span>{startError}</span>
            </div>
          ) : null}
          {isJobRunning ? (
            <div className="tasks-job">
              <div className="tasks-job-head">
                <Loader2 size={14} className="spin" />
                <span>{job?.progress?.step || 'Анализ длительных чатов…'}</span>
                {jobTotal > 0 ? <b>{fmtNum(jobDone)} / {fmtNum(jobTotal)}</b> : <b>подготовка…</b>}
              </div>
              <ProgressBar value={jobPct} color="#7c8cff" height={6} />
              {job?.log?.length ? (
                <div className="tasks-job-log">
                  {job.log.slice(-4).map((line, idx) => <div key={idx}>{line}</div>)}
                </div>
              ) : null}
              {jobIsAnother ? (
                <div className="tasks-job-note">Фоновая задача выполняется — после завершения результат откроется автоматически.</div>
              ) : null}
            </div>
          ) : null}
          {!isJobRunning && job?.error && job?.taskId === currentTaskId && currentTask?.status !== 'done' ? (
            <div className="tasks-alert is-warn">
              <AlertTriangle size={15} />
              <span>{job.error}</span>
            </div>
          ) : null}
        </Card>

        <Card className="tasks-launch-card">
          <div className="tasks-card-head">
            <span className="tasks-card-icon is-blue"><Link2 size={19} /></span>
            <div>
              <h3 className="card-title">Анализ чата на негатив по ссылке</h3>
              <p className="card-subtitle">
                Вставьте ссылку на консультацию Saby или UUID — проверим чат по регламентам, покажем признаки
                негатива и рекомендации, а события, тайминги и файлы сохраним в{' '}
                <code>data/exports/links/&lt;uuid&gt;/</code>.
              </p>
            </div>
          </div>
          <form className="tasks-link-form" onSubmit={startLinkAnalysis}>
            <label className="tasks-link-input">
              <Link2 size={15} />
              <input
                type="text"
                value={linkInput}
                onChange={(e) => setLinkInput(e.target.value)}
                placeholder="https://online.saby.ru/consultations/<uuid>"
                disabled={linkLoading}
                spellCheck={false}
                autoComplete="off"
              />
            </label>
            <button type="submit" className="btn-primary tasks-run-btn" disabled={linkLoading}>
              {linkLoading ? <Loader2 size={15} className="spin" /> : <ShieldAlert size={15} />}
              {linkLoading ? 'Анализирую чат…' : 'Проанализировать на негатив'}
            </button>
          </form>
          {linkError ? (
            <div className="tasks-alert is-error" role="alert">
              <AlertTriangle size={15} />
              <span>{linkError}</span>
            </div>
          ) : null}
          <div className="tasks-hint-line">
            <Info size={13} />
            <span>
              После проверки откроется блок «Обработка наличия негатива»: признаки недовольства, уровень,
              нужна ли задача «Обработка негатива», сценарий и фразы, чек-лист и черновик задачи. XLSX и CSV
              («Все события», «Сообщения», «Тайминги», «Сводка») сохранятся отдельно.
            </span>
          </div>
        </Card>
      </div>

      {tasks.length ? (
        <div className="tasks-history-bar">
          <span className="tasks-history-label"><Clock size={13} /> История задач</span>
          <select
            className="select tasks-history-select"
            value={currentTaskId || ''}
            onChange={(e) => selectTaskById(e.target.value)}
            aria-label="Выбрать сохранённую задачу"
          >
            {!currentTaskId ? <option value="">Выберите задачу…</option> : null}
            {tasks.map((t) => (
              <option key={t.id} value={t.id}>
                {fmtDateTime(t.createdAt)} · {t.type === 'chat-link' ? 'ссылка' : 'длительные'} · {t.title}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn-ghost tasks-refresh-btn"
            onClick={() => refreshTasks(currentTaskIdRef.current || null)}
            disabled={loadingTask}
            title="Обновить список и выбранную задачу"
          >
            <RefreshCw size={13} className={loadingTask ? 'spin' : ''} /> Обновить
          </button>
        </div>
      ) : null}

      {loadingTask && !currentTask ? (
        <Card><EmptyState title="Загружаю задачу…" text="Читаю сохранённые события и результат оценки негатива." /></Card>
      ) : null}

      {!currentTask && !loadingTask ? (
        <Card>
          <EmptyState
            title="Анализ негатива ещё не запускался"
            text="Нажмите «Проанализировать длительные чаты» или вставьте ссылку на чат в блоке «Анализ чата на негатив по ссылке» — появится вердикт по негативу, рекомендации, события и файлы."
          />
        </Card>
      ) : null}

      {currentTask ? (
        <div className={`tasks-results-stack ${isLinkTask ? 'is-link-task' : ''}`}>
          <Card className="tasks-result-card">
            <div className="tasks-result-head">
              <div className="tasks-result-title">
                <span className={`tasks-card-icon ${isLinkTask ? 'is-blue' : 'is-violet'}`}>
                  {isLinkTask ? <Link2 size={19} /> : <ListChecks size={19} />}
                </span>
                <div>
                  <div className="tasks-result-title-row">
                    <h3 className="card-title">{isLinkTask ? 'Сформированные события чата' : 'Сформированные события длительных чатов'}</h3>
                    <Badge tone={(TASK_STATUS[currentTask.status] || {}).tone || 'neutral'} dot>
                      {(TASK_STATUS[currentTask.status] || {}).label || currentTask.status}
                    </Badge>
                  </div>
                  <p className="card-subtitle">
                    {currentTask.title} · создано {fmtDateTime(currentTask.createdAt)}
                    {currentTask.finishedAt ? ` · завершено ${fmtDateTime(currentTask.finishedAt)}` : ''}
                  </p>
                </div>
              </div>
              {isLinkTask ? (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => setEventsOpen((v) => !v)}
                  aria-expanded={eventsOpen}
                >
                  {eventsOpen ? 'Свернуть события' : 'Показать события'}
                </button>
              ) : null}
            </div>

            {currentTask.status === 'partial' && currentTask.error ? (
              <div className="tasks-alert is-warn">
                <AlertTriangle size={15} />
                <span>{currentTask.error}</span>
              </div>
            ) : null}

            {isLinkTask && linkItem ? (
              <>
                <ChatMeta item={linkItem} />
                {linkItem.files ? (
                  <div className="tasks-files">
                    <div className="tasks-files-row">
                      <a className="tasks-file-btn" href={downloadUrl(linkItem.files.xlsxRel)}>
                        <FileSpreadsheet size={15} /> Скачать XLSX · 4 листа
                      </a>
                      <a className="tasks-file-btn" href={downloadUrl(linkItem.files.csvRel)}>
                        <FileText size={15} /> Скачать CSV · все события
                      </a>
                      <CopyPathButton text={linkItem.files.dir} label="Копировать папку" />
                    </div>
                    <div className="tasks-file-path" title={linkItem.files.xlsx}>
                      <FolderOpen size={13} />
                      <span>{linkItem.files.dir}</span>
                    </div>
                  </div>
                ) : null}
                <div className="tasks-events-head">
                  <div>
                    <h4>Все события консультации</h4>
                    <p>
                      {fmtNum(linkEventsCount)} событий
                      {linkItem.domainStats ? `: клиент — ${linkItem.domainStats.clientMessages}, оператор — ${linkItem.domainStats.operatorMessages}, бот — ${linkItem.domainStats.botMessages}, служебных — ${linkItem.domainStats.serviceEvents}` : ''}
                      {' '}· хронология с авторами, ролями, текстами, вложениями и служебными деталями
                    </p>
                  </div>
                </div>
                <EventsTable events={linkItem.events || []} collapsed={!eventsOpen} />
              </>
            ) : (
              <>
                <div className="tasks-stats">
                  <div className="tasks-stat">
                    <span>Чатов в анализе</span>
                    <b>{fmtNum(totals.total ?? items.length)}</b>
                    <small>проанализировано: {fmtNum(totals.analyzed ?? 0)}</small>
                  </div>
                  <div className={`tasks-stat ${Number(totals.negative) ? 'is-negative' : ''}`}>
                    <span>С негативом</span>
                    <b>{fmtNum(totals.negative ?? 0)}</b>
                    <small>высокий — {fmtNum(totals.high ?? 0)} · средний — {fmtNum(totals.medium ?? 0)} · низкий — {fmtNum(totals.low ?? 0)}</small>
                  </div>
                  <div className={`tasks-stat ${Number(totals.requiresTask) ? 'is-negative' : ''}`}>
                    <span>Требуют «Обработка негатива»</span>
                    <b>{fmtNum(totals.requiresTask ?? 0)}</b>
                    <small>связанная задача из обращения</small>
                  </div>
                  <div className="tasks-stat">
                    <span>Ждали клиента</span>
                    <b>{fmtNum(totals.autoReply ?? 0)}</b>
                    <small>сервисные «Жду вашу обратную связь»</small>
                  </div>
                  <div className="tasks-stat">
                    <span>Фразы оператора</span>
                    <b>{fmtNum(totals.forbiddenChats ?? 0)}</b>
                    <small>чатов с совпадениями по списку</small>
                  </div>
                  <div className={`tasks-stat ${Number(totals.failed) ? 'is-warn' : ''}`}>
                    <span>Ошибок загрузки</span>
                    <b>{fmtNum(totals.failed ?? 0)}</b>
                    <small>не удалось получить события</small>
                  </div>
                </div>
                <div className="tasks-params-row">
                  <span><b>День:</b> {currentTask.params?.day ? fmtDayLabel(currentTask.params.day) : '—'}</span>
                  <span><b>Линия:</b> {currentTask.params?.lineName || 'Все чатовые линии'}</span>
                  <span><b>Порог:</b> более {Math.round((Number(currentTask.params?.thresholdSec) || LONG_THRESHOLD_SEC) / 60)} минут</span>
                  <span><b>Чатов:</b> {fmtNum(items.length)}</span>
                </div>
                {taskFolder ? (
                  <div className="tasks-files">
                    <div className="tasks-files-row">
                      <CopyPathButton text={taskFolder} label="Копировать папку с XLSX/CSV" />
                    </div>
                    <div className="tasks-file-path" title={taskFolder}>
                      <FolderOpen size={13} />
                      <span>{taskFolder}</span>
                    </div>
                    <div className="tasks-hint-line">
                      <Info size={13} />
                      <span>
                        Для каждого чата сохранены отдельные XLSX и CSV: листы «Все события», «Сообщения», «Тайминги», «Сводка».
                      </span>
                    </div>
                  </div>
                ) : null}
              </>
            )}
          </Card>

          {items.length ? (
            <Card id="tasks-negativity" className="tasks-neg-card">
              <div className="tasks-section-head">
                <div className="tasks-section-title">
                  <span className="tasks-card-icon is-amber"><ShieldAlert size={19} /></span>
                  <div>
                    <h3 className="card-title tasks-neg-title">Обработка наличия негатива</h3>
                    <p className="card-subtitle">
                      Этап 2 · Проверка сформированных событий по регламентам компании и общемировым практикам снижения негатива
                    </p>
                  </div>
                </div>
                <Badge tone={Number(totals.requiresTask) ? 'red' : 'green'} dot>
                  {Number(totals.requiresTask)
                    ? `Требуют внимания: ${fmtNum(totals.requiresTask)}`
                    : 'Требующих обработки нет'}
                </Badge>
              </div>

              {negBanner ? (
                <div className={`tasks-neg-banner is-${negBanner.tone}`}>
                  <span className="tasks-neg-banner-icon"><NegBannerIcon size={20} /></span>
                  <div>
                    <div className="tasks-neg-banner-text">{negBanner.text}</div>
                    <div className="tasks-neg-banner-note">{negBanner.note}</div>
                    {negBanner.chips.length ? (
                      <div className="tasks-neg-banner-chips">
                        {negBanner.chips.map((chip) => <span key={chip}>{chip}</span>)}
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {isLinkTask && linkItem ? (
                <NegativityReport item={linkItem} />
              ) : (
                <LongChatsAnalysis
                  items={items}
                  filter={filter}
                  setFilter={setFilter}
                  search={search}
                  setSearch={setSearch}
                  expanded={expanded}
                  toggleExpand={toggleExpand}
                  totals={totals}
                />
              )}
            </Card>
          ) : null}
        </div>
      ) : null}

      <Card className="tasks-ref-card">
        <div className="tasks-section-head">
          <div className="tasks-section-title">
            <span className="tasks-card-icon is-green"><BookOpen size={19} /></span>
            <div>
              <h3 className="card-title">Регламенты и общемировые практики</h3>
              <p className="card-subtitle">
                Компания: «Энциклопедия специалиста ТП» · мир: service recovery, деэскалация, управление ожиданиями, разбор причин
              </p>
            </div>
          </div>
          <button
            type="button"
            className="btn-ghost"
            onClick={() => setShowReference((v) => !v)}
            aria-expanded={showReference}
          >
            {showReference ? 'Свернуть' : 'Показать'}
          </button>
        </div>
        {showReference ? <RegulationReference /> : null}
      </Card>

      <div className="page-note">
        <Info size={14} />
        Файлы сохраняются в data/exports/links/&lt;uuid&gt;/ (анализ по ссылке) и data/exports/long-chats/&lt;id&gt;/ (длительные чаты);
        карточки задач — в data/tasks/. Оценка негатива — эвристическая подсказка по регламентам, финальное решение принимает специалист.
      </div>
    </div>
  );
}
