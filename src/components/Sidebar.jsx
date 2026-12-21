import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CalendarOff,
  ChevronDown,
  ClipboardList,
  Database,
  LayoutDashboard,
  ListChecks,
  MessagesSquare,
  Phone,
  RefreshCw,
  ScrollText,
  ShieldAlert,
  Shuffle,
  Users,
} from 'lucide-react';
import { fmtDateTime, fmtDayLabel } from '../lib/format';
import { ProgressBar } from './ui';

const NAV = [
  { id: 'overview', label: 'Сводка', icon: LayoutDashboard },
  {
    id: 'violations',
    label: 'Отсутствия',
    icon: CalendarOff,
    children: [
      { id: 'schedule-violations', label: 'Нарушения', icon: AlertTriangle },
    ],
  },
  { id: 'employees', label: 'Сотрудники', icon: Users },
  {
    id: 'planning',
    label: 'Планирование',
    icon: CalendarClock,
    children: [
      { id: 'planning-distribution', label: 'Распределение', icon: Shuffle },
    ],
  },
  { id: 'chats', label: 'Чаты', icon: MessagesSquare },
  { id: 'telephony', label: 'Телефония', icon: Phone },
  {
    id: 'tasks',
    label: 'Задачи',
    icon: ListChecks,
    navId: 'negatives',
    children: [
      { id: 'negatives', label: 'Негативы', icon: ShieldAlert },
      { id: 'works', label: 'Проработки', icon: ClipboardList },
    ],
  },
];

export default function Sidebar({ page, onNavigate, dataset, onSync, syncing, syncInfo, chatsInfo }) {
  const [openGroups, setOpenGroups] = useState(() => new Set(['violations', 'tasks']));
  useEffect(() => {
    const group = NAV.find((item) => item.children?.some((child) => child.id === page));
    if (!group) return;
    setOpenGroups((prev) => {
      if (prev.has(group.id)) return prev;
      const next = new Set(prev);
      next.add(group.id);
      return next;
    });
  }, [page]);
  const toggleGroup = (id) => {
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const periods = dataset?.violations?.periods || [];
  const snaps = dataset?.chats?.snapshots || [];
  const operators = dataset?.chats?.operators || [];
  const employees = dataset?.employees || {};
  const saby = dataset?.saby || null;
  const progress = syncInfo?.progress || null;
  const running = Boolean(syncing || syncInfo?.running);
  const total = Number(progress?.total) || 0;
  const done = Number(progress?.done) || 0;
  const progressPct = total > 0 ? Math.min(100, (done / total) * 100) : 0;
  const chatsProgress = chatsInfo?.progress || null;
  const chatsRunning = Boolean(chatsInfo?.running);
  const chatsTotal = Number(chatsProgress?.total) || 0;
  const chatsDone = Number(chatsProgress?.done) || 0;
  const chatsPct = chatsTotal > 0 ? Math.min(100, (chatsDone / chatsTotal) * 100) : 0;
  const chatState = chatsInfo?.state || null;
  const chatsLabel = chatsInfo?.available && chatsInfo?.backgroundEnabled === false
    ? (chatState?.snapshotTs ? `приостановлен (${fmtDayLabel(chatState.day)} ${String(chatState.snapshotTs).slice(11, 16)})` : 'приостановлен')
    : chatState?.snapshotTs
      ? `${fmtDayLabel(chatState.day)} ${String(chatState.snapshotTs).slice(11, 16)}`
      : chatsInfo?.available
        ? 'ожидает первого среза'
        : 'только dev-режим';

  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="brand-mark">
          <img className="brand-avatar" src="/favicon.svg" alt="ГестAPPо" />
        </div>
        <div>
          <div className="brand-name">ГестAPPо</div>
          <div className="brand-sub">Следим за вами</div>
        </div>
      </div>

      <nav className="nav">
        <div className="nav-label">Разделы</div>
        {NAV.map(({ id, label, icon: Icon, children, navId }) => {
          if (!children?.length) {
            return (
              <button
                key={id}
                type="button"
                className={`nav-item ${page === id ? 'is-active' : ''}`}
                onClick={() => onNavigate(id)}
              >
                <Icon size={18} strokeWidth={2} />
                <span className="nav-item-text">{label}</span>
              </button>
            );
          }
          const open = openGroups.has(id);
          const hasActiveChild = children.some((child) => child.id === page);
          return (
            <div key={id} className={`nav-group ${open ? 'is-open' : ''}`}>
              <div className="nav-group-row">
                <button
                  type="button"
                  className={`nav-item ${page === id ? 'is-active' : ''} ${hasActiveChild ? 'has-active-child' : ''}`}
                  onClick={() => {
                    if (!open) toggleGroup(id);
                    onNavigate(navId || id);
                  }}
                >
                  <Icon size={18} strokeWidth={2} />
                  <span className="nav-item-text">{label}</span>
                </button>
                <button
                  type="button"
                  className="nav-toggle"
                  aria-expanded={open}
                  aria-label={open ? `Свернуть раздел «${label}»` : `Развернуть раздел «${label}»`}
                  title={open ? 'Свернуть' : 'Развернуть'}
                  onClick={() => toggleGroup(id)}
                >
                  <ChevronDown size={14} className={open ? 'is-open' : ''} />
                </button>
              </div>
              {open ? (
                <div className="nav-sub">
                  {children.map((child) => {
                    const ChildIcon = child.icon;
                    return (
                      <button
                        key={child.id}
                        type="button"
                        className={`nav-item nav-sub-item ${page === child.id ? 'is-active' : ''}`}
                        onClick={() => onNavigate(child.id)}
                      >
                        {ChildIcon ? <ChildIcon size={15} strokeWidth={2} /> : null}
                        <span className="nav-item-text">{child.label}</span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}
      </nav>

      <div className="sidebar-footer">
        <button
          type="button"
          className={`logs-tab ${page === 'logs' ? 'is-active' : ''}`}
          onClick={() => onNavigate('logs')}
          title="Логи API-запросов по обновлению данных"
        >
          <ScrollText size={12} />
          <span>Логи</span>
        </button>
        <div className="source-card">
          <div className="source-card-head">
            <Database size={15} />
            <span>Данные</span>
          </div>
          <div className="source-row">
            <span>Периодов</span>
            <b>{periods.length}</b>
          </div>
          <div className="source-row">
            <span>Сотрудников</span>
            <b>{employees.total || 0}</b>
          </div>
          <div className="source-row">
            <span>Срезов чатов</span>
            <b>{snaps.length}</b>
          </div>
          <div className="source-row">
            <span>Операторов</span>
            <b>{operators.length}</b>
          </div>
          <div className="source-updated">
            Датасет: {dataset?.generatedAt ? fmtDateTime(dataset.generatedAt) : '—'}
          </div>
          <div className="source-updated">
            Saby: {saby?.lastSyncAt ? fmtDateTime(saby.lastSyncAt) : 'ещё не синхронизировался'}
          </div>
          <div className="source-updated">
            Чаты (фон): {chatsLabel}
          </div>

          {running ? (
            <div className="sync-progress">
              <div className="sync-progress-text">
                <RefreshCw size={12} className="spin" />
                <span>{progress?.step || 'Синхронизация с Saby…'}</span>
                {total > 0 ? (
                  <b>
                    {done}/{total}
                  </b>
                ) : null}
              </div>
              <ProgressBar value={progressPct} color="#7c8cff" height={5} />
            </div>
          ) : null}

          {chatsRunning ? (
            <div className="sync-progress">
              <div className="sync-progress-text">
                <RefreshCw size={12} className="spin" />
                <span>{chatsProgress?.step || 'Сбор чатов…'}</span>
                {chatsTotal > 0 ? (
                  <b>
                    {chatsDone}/{chatsTotal}
                  </b>
                ) : null}
              </div>
              <ProgressBar value={chatsPct} color="#60a5fa" height={5} />
            </div>
          ) : null}

          <button
            type="button"
            className="sync-btn"
            onClick={onSync}
            disabled={running}
          >
            <RefreshCw size={14} className={running ? 'spin' : ''} />
            {running ? 'Синхронизация…' : 'Обновить данные'}
          </button>
        </div>
      </div>
    </aside>
  );
}
