import { useCallback, useEffect, useMemo, useState } from 'react';
import { ClipboardList, Pencil, RefreshCw, ShieldAlert } from 'lucide-react';
import { Card, CardHeader, EmptyState, PageHeader } from '../components/ui';
import WorkEditor from '../components/WorkEditor';
import EscalationAnalysisPanel from '../components/EscalationAnalysisPanel';
import ChatOpenLink from '../components/ChatOpenLink';
import { usePersistentState } from '../lib/persistentState';
import { isChatUrl, isSameChatTarget, useLastOpenedChat } from '../lib/chatOpenTracker';
import { fmtDate, fmtDateTime } from '../lib/format';
import {
  WORK_INDICATOR_ORDER,
  fmtWorkFileSize,
  workIndicatorShort,
  workIndicatorTitle,
} from '../lib/works';

function workIndicatorKeyOf(work) {
  return String(work?.indicatorKey || 'unknown');
}

/**
 * «Задачи → Проработки»: журнал проработок проблемных чатов из детализации
 * МПСП. Записи сгруппированы по показателю (Решение, Сообщений, …), содержат
 * причину, меру, ссылки «Название — Ссылка» и файлы; любую запись можно
 * отредактировать.
 */
export default function WorksPage({ initialIndicator = '' }) {
  const lastOpenedChat = useLastOpenedChat();
  const [works, setWorks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [available, setAvailable] = useState(true);
  const [filter, setFilter] = useState(initialIndicator || 'all');
  const [activeTab, setActiveTab] = usePersistentState('works.activeTab', 'works');
  const [editingId, setEditingId] = useState(null);

  const loadWorks = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    try {
      const res = await fetch(`/api/works?t=${Date.now()}`, { cache: 'no-store' });
      let json = null;
      try { json = await res.json(); } catch { /* ignore */ }
      if (!res.ok || !json?.ok) {
        throw new Error(json?.error || `HTTP ${res.status}`);
      }
      setWorks(Array.isArray(json.works) ? json.works : []);
      setAvailable(true);
      setError('');
    } catch (err) {
      setAvailable(false);
      setError(String(err?.message || err || 'Не удалось загрузить проработки'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadWorks();
  }, [loadWorks]);

  useEffect(() => {
    if (initialIndicator) {
      setFilter(initialIndicator);
      setActiveTab('works');
    }
  }, [initialIndicator, setActiveTab]);

  const counts = useMemo(() => {
    const map = {};
    for (const work of works) {
      const key = workIndicatorKeyOf(work);
      map[key] = (map[key] || 0) + 1;
    }
    return map;
  }, [works]);

  const filterKeys = useMemo(() => {
    const own = new Set();
    for (const work of works) own.add(workIndicatorKeyOf(work));
    const extra = [...own].filter((key) => !WORK_INDICATOR_ORDER.includes(key));
    return [...WORK_INDICATOR_ORDER, ...extra];
  }, [works]);

  const filtered = useMemo(() => (
    filter === 'all'
      ? works
      : works.filter((work) => workIndicatorKeyOf(work) === filter)
  ), [works, filter]);

  const handleSaveEdit = useCallback(async (id, draft) => {
    const res = await fetch(`/api/works/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(draft),
    });
    let json = null;
    try { json = await res.json(); } catch { /* ignore */ }
    if (!res.ok || !json?.ok || !json?.work) {
      throw new Error(json?.error || `Не удалось сохранить изменения (HTTP ${res.status})`);
    }
    setWorks((prev) => prev.map((work) => (work.id === id ? json.work : work)));
    setEditingId(null);
  }, []);

  const filterTitle = filter === 'all'
    ? 'Все проработки'
    : `Показатель «${workIndicatorShort(filter, filter)}» · ${workIndicatorTitle(filter, filter)}`;
  const subtitle = available
    ? `Показано ${filtered.length} из ${works.length} · логируются по показателю МПСП · файл data/works/works.json`
    : 'API проработок доступно только при запущенном dev-сервере (/api/works)';

  return (
    <div className="page works-page">
      <PageHeader
        eyebrow="Задачи"
        title="Проработки"
        subtitle="Проработки проблемных чатов по показателям МПСП и отдельная вкладка «Эскалация» — анализ корректности передачи чата на 2-ю линию"
        actions={(
          <button
            type="button"
            className="btn-ghost"
            onClick={() => { setEditingId(null); loadWorks(); }}
            disabled={loading}
          >
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
            Обновить
          </button>
        )}
      />

      <div className="works-tabbar segmented" role="tablist" aria-label="Вкладки проработок">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'works'}
          className={activeTab === 'works' ? 'is-active' : ''}
          onClick={() => setActiveTab('works')}
        >
          <ClipboardList size={14} /> Проработки <span className="works-tab-count">{works.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'escalation'}
          className={activeTab === 'escalation' ? 'is-active' : ''}
          onClick={() => setActiveTab('escalation')}
        >
          <ShieldAlert size={14} /> Эскалация
        </button>
      </div>

      {activeTab === 'escalation' ? (
        <EscalationAnalysisPanel />
      ) : (
      <Card className="table-card works-card">
        <CardHeader
          title={filterTitle}
          subtitle={subtitle}
        />

        {available ? (
          <div className="chip-row works-filters" role="group" aria-label="Фильтр проработок по показателю">
            <button
              type="button"
              className={`metric-chip ${filter === 'all' ? 'is-active' : ''}`}
              onClick={() => setFilter('all')}
            >
              Все <span className="metric-chip-count">{works.length}</span>
            </button>
            {filterKeys.map((key) => (
              <button
                key={key}
                type="button"
                className={`metric-chip ${filter === key ? 'is-active' : ''}`}
                onClick={() => setFilter(key)}
                title={workIndicatorTitle(key, key)}
              >
                {workIndicatorShort(key, key)} <span className="metric-chip-count">{counts[key] || 0}</span>
              </button>
            ))}
          </div>
        ) : null}

        {!available ? (
          <EmptyState
            title="API проработок недоступно"
            text={error
              ? `Не удалось получить список: ${error}. Запустите npm run dev — сохранение проработок работает через локальный API.`
              : 'Запустите npm run dev — сохранение и редактирование проработок работает через локальный API /api/works.'}
          />
        ) : loading && !works.length ? (
          <div className="works-loading">Загрузка проработок…</div>
        ) : filtered.length === 0 ? (
          <EmptyState
            title={works.length ? 'Проработок по этому показателю нет' : 'Проработок пока нет'}
            text={works.length
              ? 'Выберите другой показатель в фильтре или создайте проработку из детализации МПСП.'
              : 'Откройте «Сводка → МПСП → Детализация», нажмите на проблемный показатель (например, «Решение», «Сообщений», «FG» или «Оценка») и создайте проработку для проблемного чата или оценки.'}
          />
        ) : (
          <div className="works-list">
            {filtered.map((work) => {
              const key = workIndicatorKeyOf(work);
              const short = workIndicatorShort(key, work.indicatorShort || work.indicatorTitle);
              const fullTitle = work.indicatorTitle || workIndicatorTitle(key, key);
              const chat = work.chat || {};
              const chatBits = [
                chat.chatId ? `Чат № ${chat.chatId}` : null,
                chat.client || null,
                chat.day ? fmtDate(chat.day) : null,
                chat.channel || null,
              ].filter(Boolean);
              const contextLinks = Array.isArray(work.contextLinks) ? work.contextLinks : [];
              const isEditing = editingId === work.id;
              const hasLastOpenedChat = isSameChatTarget({
                uuid: chat.chatUuid,
                url: chat.chatUrl,
                chatId: chat.chatId,
              }, lastOpenedChat) || contextLinks.some((link) => (
                isChatUrl(link?.url) && isSameChatTarget(link.url, lastOpenedChat)
              ));
              return (
                <article className={`work-item ${isEditing ? 'is-editing' : ''} ${hasLastOpenedChat ? 'is-last-opened-row' : ''}`} key={work.id}>
                  <div className="work-item-head">
                    <div className="work-item-title-wrap">
                      <span className="work-indicator-badge" title={fullTitle}>{short}</span>
                      {fullTitle && fullTitle !== short ? (
                        <span className="work-indicator-full">{fullTitle}</span>
                      ) : null}
                      <span className="work-item-employee">{work.employeeName || 'Сотрудник не указан'}</span>
                      {work.groupName ? <span className="work-item-group">{work.groupName}</span> : null}
                    </div>
                    <div className="work-item-actions">
                      <span
                        className="work-item-date"
                        title={`Создано: ${fmtDateTime(work.createdAt)}`}
                      >
                        изменено {fmtDateTime(work.updatedAt || work.createdAt)}
                      </span>
                      {!isEditing ? (
                        <button
                          type="button"
                          className="work-edit-btn"
                          onClick={() => setEditingId(work.id)}
                        >
                          <Pencil size={13} /> Редактировать
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {(chatBits.length || chat.chatUrl || contextLinks.length) ? (
                    <div className="work-item-context">
                      {chatBits.length ? (
                        <span className="work-context-main">{chatBits.join(' · ')}</span>
                      ) : null}
                      {chat.chatUrl ? (
                        <ChatOpenLink href={chat.chatUrl} target="_blank" rel="noopener noreferrer">
                          Открыть чат
                        </ChatOpenLink>
                      ) : null}
                      {contextLinks.map((link, linkIndex) => (
                        isChatUrl(link.url) ? (
                          <ChatOpenLink
                            key={link.id || link.url || linkIndex}
                            href={link.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={link.url}
                          >
                            {link.title || 'Открыть'}
                          </ChatOpenLink>
                        ) : (
                          <a
                            key={link.id || link.url || linkIndex}
                            href={link.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={link.url}
                          >
                            {link.title || 'Открыть'}
                          </a>
                        )
                      ))}
                    </div>
                  ) : null}

                  {work.metricText || work.indicatorValue || work.periodLabel ? (
                    <div className="work-item-metric">
                      {work.metricText || ''}
                      {work.indicatorValue ? ` · показатель сотрудника: ${work.indicatorValue}` : ''}
                      {work.indicatorDetail ? ` (${work.indicatorDetail})` : ''}
                      {work.periodLabel ? ` · период: ${work.periodLabel}` : ''}
                    </div>
                  ) : null}

                  {isEditing ? (
                    <div className="work-item-editor">
                      <WorkEditor
                        initial={{
                          reason: work.reason,
                          measure: work.measure,
                          links: work.links,
                          attachments: work.attachments,
                        }}
                        onSave={(draft) => handleSaveEdit(work.id, draft)}
                        onCancel={() => setEditingId(null)}
                        saveLabel="Сохранить изменения"
                        onCancelLabel="Отмена"
                      />
                    </div>
                  ) : (
                    <>
                      <div className="work-item-grid">
                        <div className="work-item-block">
                          <div className="work-item-block-label">Причина</div>
                          <div className="work-item-text">{work.reason}</div>
                        </div>
                        <div className="work-item-block">
                          <div className="work-item-block-label">Мера</div>
                          <div className="work-item-text">{work.measure}</div>
                        </div>
                      </div>

                      {(work.links?.length || work.attachments?.length) ? (
                        <div className="work-item-extra">
                          {work.links?.length ? (
                            <div className="work-item-links">
                              <span className="work-item-block-label">Ссылки</span>
                              <div className="work-links-view">
                                {work.links.map((link) => (
                                  <a
                                    key={link.id || link.url}
                                    className="work-link-view"
                                    href={link.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    title={link.url}
                                  >
                                    <b>{link.title}</b>
                                    <span>— {link.url}</span>
                                  </a>
                                ))}
                              </div>
                            </div>
                          ) : null}
                          {work.attachments?.length ? (
                            <div className="work-item-files">
                              <span className="work-item-block-label">Файлы</span>
                              <div className="work-files-view">
                                {work.attachments.map((file) => (
                                  <a
                                    key={file.id || file.url}
                                    className="work-file-view"
                                    href={file.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    title={`Открыть файл: ${file.name}`}
                                  >
                                    {file.name}
                                    <em>{fmtWorkFileSize(file.size)}</em>
                                  </a>
                                ))}
                              </div>
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </Card>
      )}
    </div>
  );
}
