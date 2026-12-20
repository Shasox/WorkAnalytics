import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import Sidebar from './components/Sidebar';
import OverviewPage from './pages/OverviewPage';
import ViolationsPage from './pages/ViolationsPage';
import ScheduleViolationsPage from './pages/ScheduleViolationsPage';
import ChatsPage from './pages/ChatsPage';
import EmployeesPage from './pages/EmployeesPage';
import PlanningPage from './pages/PlanningPage';
import TelephonyPage from './pages/TelephonyPage';
import TasksPage from './pages/TasksPage';
import WorksPage from './pages/WorksPage';
import LogsPage from './pages/LogsPage';

const DATASET_URL = '/data/dataset.json';
const PAGES = [
  'overview', 'violations', 'schedule-violations', 'employees', 'planning', 'chats', 'telephony', 'negatives', 'works', 'logs',
];

function readHash() {
  const raw = window.location.hash.replace(/^#\/?/, '');
  const [pathPart, queryPart = ''] = raw.split('?');
  // Старые ссылки #tasks ведут в «Задачи → Негативы»
  const normalizedPart = pathPart === 'tasks' ? 'negatives' : pathPart;
  const page = PAGES.includes(normalizedPart) ? normalizedPart : 'overview';
  const params = {};
  for (const [k, v] of new URLSearchParams(queryPart)) {
    if (v) params[k] = v;
  }
  return { page, params };
}

function pluralPeriods(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'период';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'периода';
  return 'периодов';
}

export default function App() {
  const [dataset, setDataset] = useState(null);
  const [error, setError] = useState(null);
  const [route, setRoute] = useState(readHash);
  const [syncing, setSyncing] = useState(false);
  const [syncInfo, setSyncInfo] = useState({
    running: false,
    progress: null,
    state: null,
    log: [],
  });
  const [toast, setToast] = useState(null);
  const [chatsJob, setChatsJob] = useState({
    available: false,
    running: false,
    progress: null,
    state: null,
    nextRunAt: null,
    intervalMs: null,
    backgroundEnabled: true,
    error: null,
  });
  const [chatsRefreshing, setChatsRefreshing] = useState(false);
  const toastTimer = useRef(null);
  const syncBusy = useRef(false);
  const runToken = useRef(0);
  const chatsBusy = useRef(false);
  const requestedChatsTs = useRef(null);
  const lastInteractionAt = useRef(0);
  const autoReloadTimer = useRef(null);

  const showToast = useCallback((toastValue) => {
    setToast(toastValue);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 4500);
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${DATASET_URL}?t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      setDataset(json);
      setError(null);
      return json;
    } catch (err) {
      setError(err?.message || String(err));
      return null;
    }
  }, []);

  const navigate = useCallback((nextPage, params = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v != null && v !== '') qs.set(k, String(v));
    }
    const query = qs.toString();
    const nextHash = `#${nextPage}${query ? `?${query}` : ''}`;
    if (window.location.hash === nextHash) {
      setRoute(readHash());
    } else {
      window.location.hash = nextHash;
    }
  }, []);

  const handleFilterSync = useCallback((category, period) => {
    const qs = new URLSearchParams();
    if (category && category !== 'all') qs.set('category', category);
    if (period) qs.set('period', period);
    const query = qs.toString();
    const hash = `#violations${query ? `?${query}` : ''}`;
    if (window.location.hash !== hash) {
      window.history.replaceState(null, '', hash);
    }
    setRoute({ page: 'violations', params: Object.fromEntries(qs) });
  }, []);

  const pollSabyUntilDone = useCallback(async (token) => {
    for (let i = 0; i < 900; i += 1) {
      if (runToken.current !== token) return null;
      let status;
      try {
        const res = await fetch('/api/saby/status', { cache: 'no-store' });
        if (!res.ok) return { failed: true, message: `HTTP ${res.status}` };
        status = await res.json();
      } catch (err) {
        return { failed: true, message: err?.message || String(err) };
      }
      if (runToken.current !== token) return null;
      setSyncInfo({
        running: Boolean(status.running),
        progress: status.progress || null,
        state: status.state || null,
        log: status.log || [],
      });
      if (!status.running) return status;
      await new Promise((resolve) => {
        setTimeout(resolve, 1000);
      });
    }
    return { failed: true, message: 'Превышено время ожидания синхронизации' };
  }, []);

  const runLocalSync = useCallback(async () => {
    const res = await fetch('/api/sync', { method: 'POST', cache: 'no-store' });
    const result = await res.json().catch(() => ({ ok: false, log: 'Некорректный ответ сервера' }));
    if (!res.ok || !result.ok) throw new Error(result.log || 'Ошибка локальной синхронизации');
    await load();
    showToast({ type: 'ok', text: 'Данные пересобраны из локальных источников' });
  }, [load, showToast]);

  const startSabySync = useCallback(
    async ({ manual = false } = {}) => {
      if (syncBusy.current) return;
      syncBusy.current = true;
      const token = (runToken.current += 1);
      setSyncing(true);
      setSyncInfo((prev) => ({
        ...prev,
        running: true,
        progress: { step: 'Запуск синхронизации с Saby…', done: 0, total: 0 },
      }));
      try {
        let res;
        try {
          res = await fetch('/api/saby/refresh', { method: 'POST', cache: 'no-store' });
        } catch (err) {
          throw Object.assign(new Error(err?.message || 'Сервер недоступен'), { unavailable: true });
        }
        if (res.status === 404 || res.status === 405) {
          throw Object.assign(new Error('Saby-API недоступен'), { unavailable: true });
        }
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`Сервер вернул HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ''}`);
        }
        const info = await res.json();
        if (runToken.current !== token) return;
        setSyncInfo({
          running: Boolean(info.running),
          progress: info.progress || null,
          state: info.state || null,
          log: info.log || [],
        });

        const final = await pollSabyUntilDone(token);
        if (!final) return;
        if (final.failed) throw new Error(final.message);

        const state = final.state || null;
        await load();
        if (state?.ok) {
          const count = Number(state.successes) || 0;
          showToast({ type: 'ok', text: `Saby: данные обновлены · ${count} ${pluralPeriods(count)}` });
        } else if (state?.partial || (Number(state?.successes) || 0) > 0) {
          showToast({
            type: 'warn',
            text: 'Saby: данные обновлены частично — часть периодов недоступна',
          });
        } else {
          const reason = state?.errors?.[0] || final.error || 'не удалось получить данные';
          showToast({ type: 'err', text: `Saby: ${reason}` });
        }
      } catch (err) {
        if (err?.unavailable && manual) {
          try {
            await runLocalSync();
          } catch (localErr) {
            showToast({ type: 'err', text: `Не удалось обновить данные: ${localErr.message}` });
          }
        } else if (manual) {
          showToast({ type: 'err', text: `Не удалось обновить данные: ${err.message}` });
        } else {
          showToast({ type: 'warn', text: `Saby недоступен: ${err.message}. Показаны сохранённые данные.` });
        }
      } finally {
        syncBusy.current = false;
        setSyncing(false);
        setSyncInfo((prev) => ({ ...prev, running: false }));
      }
    },
    [load, pollSabyUntilDone, runLocalSync, showToast],
  );

  const applyChatsStatus = useCallback((status) => {
    setChatsJob((prev) => ({
      available: true,
      running: Boolean(status?.running),
      progress: status?.progress || null,
      state: status?.state || null,
      nextRunAt: status?.nextRunAt || null,
      intervalMs: status?.intervalMs || prev.intervalMs || 5 * 60 * 1000,
      backgroundEnabled: status?.backgroundEnabled !== false,
      error: status?.error || null,
    }));
  }, []);

  const pollChatsStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/chats/status', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const status = await res.json();
      applyChatsStatus(status);
      return status;
    } catch {
      setChatsJob((prev) => (prev.available ? { ...prev, available: false } : prev));
      return null;
    }
  }, [applyChatsStatus]);

  const refreshChats = useCallback(async () => {
    if (chatsBusy.current) return;
    chatsBusy.current = true;
    setChatsRefreshing(true);
    try {
      let res;
      try {
        res = await fetch('/api/chats/refresh', { method: 'POST', cache: 'no-store' });
      } catch (err) {
        throw new Error(err?.message || 'Сервер недоступен');
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const status = await res.json();
      applyChatsStatus(status);
      let final = status;
      if (status?.running) {
        for (let i = 0; i < 180; i += 1) {
          await new Promise((resolve) => {
            setTimeout(resolve, 1000);
          });
          const next = await pollChatsStatus();
          if (!next) break;
          final = next;
          if (!next.running) break;
        }
      }
      if (final?.state) {
        await load();
        if (final.state.ok) {
          showToast({
            type: 'ok',
            text: `Чаты: срез собран · ${final.state.rows || 0} операторов, очередь ${final.state.queue || 0}`,
          });
        } else if (final.state.partial) {
          showToast({
            type: 'warn',
            text: `Чаты: срез собран частично${final.state.errors?.[0] ? ` — ${final.state.errors[0]}` : ''}`,
          });
        } else {
          showToast({
            type: 'err',
            text: `Чаты: ${final.state.errors?.[0] || 'не удалось собрать срез'}`,
          });
        }
      }
    } catch (err) {
      showToast({ type: 'err', text: `Не удалось опросить чаты: ${err.message}` });
    } finally {
      chatsBusy.current = false;
      setChatsRefreshing(false);
    }
  }, [applyChatsStatus, load, pollChatsStatus, showToast]);

  useEffect(() => {
    const onHashChange = () => setRoute(readHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    let cancelled = false;
    pollChatsStatus();
    const id = setInterval(() => {
      if (!cancelled) pollChatsStatus();
    }, 15000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [pollChatsStatus]);

  // Отслеживаем последнее действие пользователя, чтобы не перечитывать
  // тяжёлый dataset.json (сотни МБ) посреди клика/ввода/скролла.
  useEffect(() => {
    const mark = () => { lastInteractionAt.current = Date.now(); };
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
    events.forEach((name) => window.addEventListener(name, mark, { passive: true }));
    return () => events.forEach((name) => window.removeEventListener(name, mark));
  }, []);

  // Когда фоновый сбор чатов сохранил новый срез — перечитываем датасет,
  // но откладываем загрузку до паузы в действиях пользователя (4 с), чтобы
  // парсинг большого JSON не подвешивал интерфейс во время работы с бордом.
  useEffect(() => {
    const ts = chatsJob.state?.snapshotTs;
    if (!ts || !dataset) return undefined;
    if (dataset.chats?.lastSnapshotTs === ts) return undefined;
    if (requestedChatsTs.current === ts) return undefined;
    requestedChatsTs.current = ts;
    const tryReload = () => {
      const active = document.activeElement;
      const editing = Boolean(active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName));
      const quietFor = Date.now() - (lastInteractionAt.current || 0);
      if (editing || quietFor < 4000) {
        autoReloadTimer.current = setTimeout(tryReload, 2000);
        return;
      }
      autoReloadTimer.current = null;
      load();
    };
    if (autoReloadTimer.current) clearTimeout(autoReloadTimer.current);
    autoReloadTimer.current = setTimeout(tryReload, 1200);
    return () => {
      if (autoReloadTimer.current) {
        clearTimeout(autoReloadTimer.current);
        autoReloadTimer.current = null;
      }
    };
  }, [chatsJob.state, dataset, load]);

  useEffect(() => {
    // При загрузке/обновлении страницы показываем сохранённый датасет без
    // автоматической синхронизации Saby (включая нарушения графиков).
    // Синхронизация запускается только вручную кнопкой «Обновить».
    load();
    return () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
    };
  }, [load]);

  const handleSync = useCallback(() => {
    startSabySync({ manual: true });
  }, [startSabySync]);

  if (error && !dataset) {
    return (
      <div className="screen">
        <div className="error-box">
          <h2>Не удалось загрузить данные</h2>
          <p>{error}</p>
          <p>
            Убедитесь, что запущен dev-сервер, и выполните <code>npm run sync</code> в папке
            WorkAnalytics.
          </p>
          <div>
            <button type="button" className="btn-primary" onClick={load}>
              <RefreshCw size={14} /> Повторить
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!dataset) {
    return (
      <div className="screen">
        <div className="loader-card">
          <div className="spinner" />
          <div>Загружаю данные аналитики…</div>
        </div>
      </div>
    );
  }

  const warnings = dataset.warnings || [];
  const { page, params } = route;
  const progress = syncInfo.progress;

  return (
    <div className="app-shell">
      <Sidebar
        page={page}
        onNavigate={navigate}
        dataset={dataset}
        onSync={handleSync}
        syncing={syncing}
        syncInfo={syncInfo}
        chatsInfo={chatsJob}
      />
      <main className="main">
        {syncInfo.running ? (
          <div className="sync-banner" role="status">
            <RefreshCw size={14} className="spin" />
            <span className="sync-banner-text">
              Синхронизация с Saby: {progress?.step || 'подготовка…'}
            </span>
            {progress?.total ? (
              <span className="sync-banner-count">
                {Math.min(progress.done || 0, progress.total)}/{progress.total}
              </span>
            ) : null}
          </div>
        ) : null}

        {warnings.length > 0 ? (
          <div className="warn-banner">
            <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              {warnings.map((w) => (
                <div key={w}>{w}</div>
              ))}
            </div>
          </div>
        ) : null}

        {page === 'overview' ? <OverviewPage dataset={dataset} onNavigate={navigate} /> : null}
        {page === 'violations' ? (
          <ViolationsPage
            dataset={dataset}
            initialCategory={params.category || 'all'}
            initialPeriod={params.period || null}
            onFilterChange={handleFilterSync}
          />
        ) : null}
        {page === 'schedule-violations' ? (
          <ScheduleViolationsPage dataset={dataset} onSync={handleSync} syncing={syncing} />
        ) : null}
        {page === 'planning' ? <PlanningPage dataset={dataset} /> : null}
        {page === 'chats' ? (
          <ChatsPage
            dataset={dataset}
            chatsSync={{
              available: chatsJob.available,
              running: chatsJob.running,
              progress: chatsJob.progress,
              state: chatsJob.state,
              nextRunAt: chatsJob.nextRunAt,
              intervalMs: chatsJob.intervalMs,
              backgroundEnabled: chatsJob.backgroundEnabled,
              error: chatsJob.error,
              refreshing: chatsRefreshing,
              onRefresh: refreshChats,
            }}
          />
        ) : null}
        {page === 'telephony' ? <TelephonyPage /> : null}
        {page === 'negatives' ? <TasksPage dataset={dataset} onNavigate={navigate} /> : null}
        {page === 'works' ? <WorksPage initialIndicator={params.indicator || ''} /> : null}
        {page === 'logs' ? <LogsPage dataset={dataset} /> : null}
        {page === 'employees' ? <EmployeesPage dataset={dataset} /> : null}
      </main>

      {toast ? (
        <div className={`toast toast-${toast.type}`} role="status">
          {toast.type === 'ok' ? <span>✓</span> : <AlertTriangle size={15} />}
          {toast.text}
        </div>
      ) : null}
    </div>
  );
}
