import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Circle,
  Clock,
  FileText,
  Info,
  MessageSquareWarning,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { Badge } from './ui';
import ChatOpenLink from './ChatOpenLink';
import {
  FORBIDDEN_PHRASES,
  NEGATIVE_SCENARIOS,
  NEGATIVITY_CHECKLIST,
  NEGATIVITY_RULES,
  NEGATIVITY_TASK_FIELDS,
  QUALITY_STANDARDS,
  REGULATIONS_META,
  WORLD_PRACTICES,
} from '../lib/negativityRegulations';

const SEVERITY_TONE = {
  high: 'red',
  medium: 'orange',
  low: 'blue',
  none: 'green',
};

const RISK_ICON = {
  info: Info,
  warn: Clock,
  high: AlertTriangle,
  good: CheckCircle2,
};

function Section({ icon: Icon, title, subtitle, children, className = '' }) {
  return (
    <section className={`neg-section ${className}`}>
      <div className="neg-section-head">
        {Icon ? <span className="neg-section-icon"><Icon size={14} /></span> : null}
        <div>
          <h4>{title}</h4>
          {subtitle ? <p>{subtitle}</p> : null}
        </div>
      </div>
      <div className="neg-section-body">{children}</div>
    </section>
  );
}

function riskToneClass(tone) {
  if (tone === 'high') return 'is-high';
  if (tone === 'warn') return 'is-warn';
  if (tone === 'good') return 'is-good';
  return 'is-info';
}

function ForbiddenChecks({ checks }) {
  const matches = checks?.forbidden?.matches || [];
  const total = Number(checks?.forbidden?.total) || 0;
  const grouped = useMemo(() => {
    const map = new Map();
    for (const m of matches) {
      if (!map.has(m.categoryId)) map.set(m.categoryId, []);
      map.get(m.categoryId).push(m);
    }
    return FORBIDDEN_PHRASES
      .map((cat) => ({ ...cat, list: map.get(cat.id) || [] }))
      .filter((cat) => cat.list.length > 0);
  }, [matches]);

  if (!total && !grouped.length) {
    return (
      <div className="neg-ok-line">
        <CheckCircle2 size={14} />
        <span>Совпадений с запрещёнными и нерекомендованными фразами не найдено.</span>
      </div>
    );
  }

  return (
    <div className="neg-forbidden">
      {grouped.map((cat) => (
        <div className="neg-forbidden-group" key={cat.id}>
          <div className="neg-forbidden-head">
            <Badge tone="amber" dot>{cat.category}</Badge>
            <span className="muted">совпадений: {cat.list.length}</span>
          </div>
          <p className="neg-hint">{cat.hint}</p>
          <ul className="neg-quote-list">
            {cat.list.slice(0, 6).map((m, idx) => (
              <li key={`${m.index}-${m.phrase}-${idx}`}>
                <div className="neg-quote-meta">
                  <span>{m.at || '—'}</span>
                  <span>·</span>
                  <span>{m.author || 'Оператор'}</span>
                  <span className="neg-phrase">«{m.matched || m.phrase}»</span>
                </div>
                <div className="neg-quote-text">{m.quote}</div>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {total > 0 ? (
        <p className="neg-hint">
          Найдено совпадений: {total}. Это эвристика по списку «Запрещенные фразы» — оцените контекст реплики.
        </p>
      ) : null}
    </div>
  );
}

export default function NegativityReport({ item, compact = false }) {
  const neg = item?.negativity;
  const [checked, setChecked] = useState({});
  if (!neg) {
    return (
      <div className="neg-report neg-report-empty">
        {item?.error
          ? `Не удалось сформировать события чата: ${item.error}`
          : 'Оценка негатива для этого чата не сформирована.'}
      </div>
    );
  }
  const tone = SEVERITY_TONE[neg.severity] || 'neutral';
  const checks = neg.operatorChecks || {};
  const risks = neg.riskFactors || [];
  const communicationIssues = neg.communicationIssues || [];
  const scenarios = neg.scenarios || [];
  const taskDraft = neg.taskDraft || {};
  const checklist = neg.checklist || [];
  const toggleCheck = (id) => setChecked((prev) => ({ ...prev, [id]: !prev[id] }));
  const checkedCount = checklist.filter((it) => checked[it.id]).length;
  const safeTaskUrl = taskDraft.sourceUrl || item.sourceUrl || '';
  const lineName = item.lineName || '';

  return (
    <div className={`neg-report ${compact ? 'is-compact' : ''}`}>
      <div className={`neg-verdict is-${neg.severity}`}>
        <span className={`neg-verdict-icon is-${neg.severity}`}>
          {neg.negative ? <ShieldAlert size={22} /> : <ShieldCheck size={22} />}
        </span>
        <div className="neg-verdict-main">
          <div className="neg-verdict-badges">
            <Badge tone={tone} dot>
              {neg.negative ? `Негатив: ${neg.severityLabel} уровень` : 'Негатив не выявлен'}
            </Badge>
            {neg.requiresTask ? (
              <Badge tone="red" dot>Требуется «Обработка негатива»</Badge>
            ) : (
              <Badge tone="green" dot>Задача «Обработка негатива» не требуется</Badge>
            )}
            {Number(neg.autoReplyCount) > 0 ? (
              <Badge tone="blue" dot>
                Ждали клиента{Number(neg.autoReplyCount) > 1 ? ` ×${neg.autoReplyCount}` : ''}
              </Badge>
            ) : null}
            {Number(checks.forbidden?.total) > 0 ? (
              <Badge tone="amber" dot>Фразы оператора: {checks.forbidden.total}</Badge>
            ) : null}
            {lineName ? <span className="neg-line-name">{lineName}</span> : null}
          </div>
          <p className="neg-headline">{neg.headline}</p>
          {neg.requiresTask ? (
            <p className="neg-task-rule">
              Регламент: при любом проявлении негатива оформите связанную задачу «Обработка негатива» из обращения
              (в «Правилах идеального чата» также встречается название «Отработка негатива»).
            </p>
          ) : (
            <p className="neg-task-rule is-muted">
              Явных проявлений недовольства в сообщениях клиента не найдено. Проверьте факторы ниже: они помогают
              снизить риск негатива и жалобы.
            </p>
          )}
          {neg.firstLineException?.applies ? (
            <div className="neg-exception">
              <Info size={14} />
              <span>{neg.firstLineException.note}</span>
            </div>
          ) : null}
        </div>
      </div>

      {risks.length ? (
        <Section
          icon={Clock}
          title="Факторы и наблюдения по чату"
          subtitle="Тайминги, ожидание клиента, сервисные уведомления и статус обращения"
        >
          <div className="neg-risk-list">
            {risks.map((risk) => {
              const Icon = RISK_ICON[risk.tone] || Info;
              return (
                <div className={`neg-risk ${riskToneClass(risk.tone)}`} key={risk.id}>
                  <span className="neg-risk-icon"><Icon size={14} /></span>
                  <div>
                    <div className="neg-risk-label">{risk.label}</div>
                    <div className="neg-risk-detail">{risk.detail}</div>
                  </div>
                </div>
              );
            })}
          </div>
        </Section>
      ) : null}

      {communicationIssues.length ? (
        <Section
          icon={MessageSquareWarning}
          title="Коммуникация оператора: что усиливало негатив"
          subtitle={`Пропущенный сигнал негатива, спор, обвинения клиента и отфутбливающие формулировки · замечаний: ${communicationIssues.length}`}
          className="neg-comm-section"
        >
          <div className="neg-comm-list">
            {communicationIssues.map((issue) => {
              const issueMatches = issue.matches || [];
              const issueTone = issue.severity === 'high' ? 'red' : 'orange';
              return (
                <div className={`neg-comm-issue is-${issue.severity || 'warn'}`} key={issue.id}>
                  <div className="neg-comm-head">
                    <div className="neg-comm-title">{issue.title}</div>
                    <div className="neg-comm-badges">
                      {issueMatches.length > 1 ? <Badge tone="neutral">×{issueMatches.length}</Badge> : null}
                      <Badge tone={issueTone} dot>
                        {issue.severity === 'high' ? 'критично' : 'усиливает негатив'}
                      </Badge>
                    </div>
                  </div>
                  {issue.why ? <p className="neg-comm-why">{issue.why}</p> : null}
                  {issueMatches.length ? (
                    <ul className="neg-comm-matches">
                      {issueMatches.map((m, idx) => (
                        <li key={`${issue.id}-${idx}`}>
                          <div className="neg-quote-meta">
                            {m.operatorAt ? (
                              <>
                                <span>{m.at || '—'}</span>
                                <span>→</span>
                                <span>{m.operatorAt}</span>
                                <span className="neg-quote-tag">пропущенный сигнал</span>
                              </>
                            ) : <span>{m.at || '—'}</span>}
                          </div>
                          {m.operatorQuote ? (
                            <>
                              <div className="neg-comm-quote is-client">
                                <b>Клиент:</b> «{m.quote || ''}»
                              </div>
                              <div className="neg-comm-quote is-operator">
                                <b>Оператор:</b> «{m.operatorQuote}»
                              </div>
                            </>
                          ) : (
                            <div className="neg-comm-quote is-operator">
                              <b>Оператор:</b> «{m.quote || ''}»
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {issue.recommendation ? (
                    <div className="neg-comm-fix">
                      <div className="neg-comm-fix-label">Как лучше</div>
                      <p>{issue.recommendation}</p>
                      {issue.betterPhrases?.length ? (
                        <div className="neg-comm-phrases">
                          {issue.betterPhrases.map((phrase, idx) => (
                            <div className="neg-phrase-item" key={idx}>{phrase}</div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </Section>
      ) : null}

      <div className="neg-columns">
        <div className="neg-col">
          <Section
            icon={MessageSquareWarning}
            title="Признаки недовольства клиента"
            subtitle="Формулировки из регламента «Оформить обработку негатива специалистом техподдержки» и маркеры ситуаций"
          >
            {neg.signs?.length ? (
              <div className="neg-sign-list">
                {neg.signs.map((sign) => (
                  <div className="neg-sign" key={sign.id}>
                    <div className="neg-sign-head">
                      <b>{sign.label}</b>
                      <Badge tone={sign.count > 1 ? 'orange' : 'neutral'}>×{sign.count}</Badge>
                    </div>
                    {sign.examples?.length ? (
                      <ul className="neg-example-list">
                        {sign.examples.map((ex, idx) => (
                          <li key={`${sign.id}-${ex.index}-${idx}`}>
                            <span className="neg-example-time">{ex.at || '—'}</span>
                            <span className="neg-example-text">«{ex.quote}»</span>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : (
              <div className="neg-ok-line">
                <CheckCircle2 size={14} />
                <span>Признаки недовольства в сообщениях клиента не обнаружены.</span>
              </div>
            )}
            {neg.clientQuotes?.length ? (
              <div className="neg-quotes-block">
                <div className="neg-subtitle">Цитаты клиента для разбора</div>
                <ul className="neg-quote-list">
                  {neg.clientQuotes.slice(0, compact ? 6 : 10).map((q) => (
                    <li key={`${q.index}-${q.at}`}>
                      <div className="neg-quote-meta">
                        <span>{q.at || '—'}</span>
                        <span>·</span>
                        <span>{q.author || 'Клиент'}</span>
                        {(q.signLabels || []).slice(0, 3).map((label) => (
                          <span className="neg-quote-tag" key={label}>{label}</span>
                        ))}
                      </div>
                      <div className="neg-quote-text">{q.text}</div>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </Section>

          <Section
            icon={FileText}
            title="Проверка ответов оператора"
            subtitle="Запрещённые фразы, обращение на «Вы», благодарность за ожидание"
          >
            <div className="neg-op-facts">
              <span className={`neg-fact ${checks.youAddress?.ok ? 'is-ok' : 'is-warn'}`}>
                {checks.youAddress?.ok ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
                Обращение только на «Вы»: {checks.youAddress?.ok ? 'нарушений не найдено' : `найдено ${checks.youAddress?.count || 0}`}
              </span>
              <span className={`neg-fact ${checks.thanksForWaiting?.needed ? (checks.thanksForWaiting?.found ? 'is-ok' : 'is-warn') : 'is-neutral'}`}>
                {checks.thanksForWaiting?.needed
                  ? (checks.thanksForWaiting?.found ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />)
                  : <Info size={13} />}
                Благодарность за ожидание:{' '}
                {checks.thanksForWaiting?.needed
                  ? (checks.thanksForWaiting?.found ? 'есть' : 'не найдена при ожидании ≥ 5 мин')
                  : 'ожидание короткое'}
              </span>
            </div>
            {checks.youAddress?.examples?.length ? (
              <ul className="neg-quote-list neg-compact-list">
                {checks.youAddress.examples.slice(0, 3).map((ex, idx) => (
                  <li key={`${ex.index}-${idx}`}>
                    <div className="neg-quote-meta">
                      <span>{ex.at || '—'}</span>
                      <span className="neg-quote-tag">обращение на «ты»</span>
                    </div>
                    <div className="neg-quote-text">{ex.quote}</div>
                  </li>
                ))}
              </ul>
            ) : null}
            <ForbiddenChecks checks={checks} />
            {checks.notes?.length ? (
              <ul className="neg-notes">
                {checks.notes.map((note, idx) => (
                  <li key={idx}><Info size={13} /><span>{note}</span></li>
                ))}
              </ul>
            ) : null}
          </Section>
        </div>

        <div className="neg-col">
          {scenarios.length ? (
            <Section
              icon={Sparkles}
              title="Сценарий и рекомендованные фразы"
              subtitle="Из «Работы с негативом клиента в чате», «Консультации в чате» и стандарта фраз"
            >
              <div className="neg-scenario-list">
                {scenarios.map((sc) => (
                  <div className="neg-scenario" key={sc.id}>
                    <div className="neg-scenario-title">{sc.title}</div>
                    {sc.situation ? <p className="neg-scenario-situation">{sc.situation}</p> : null}
                    {sc.actions?.length ? (
                      <ul className="neg-action-list">
                        {sc.actions.map((a, idx) => <li key={idx}>{a}</li>)}
                      </ul>
                    ) : null}
                    {sc.phrases?.length ? (
                      <div className="neg-phrases">
                        <div className="neg-subtitle">Что говорить</div>
                        {sc.phrases.map((p, idx) => <div className="neg-phrase-item" key={idx}>{p}</div>)}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </Section>
          ) : (
            <Section
              icon={Sparkles}
              title="Сценарий и рекомендованные фразы"
              subtitle="Профилактика негатива"
            >
              <p className="neg-hint">
                Конкретный негативный сценарий не сработал. Если клиент проявит недовольство — используйте общие
                фразы снижения напряжения: «Понимаю, как это неприятно. Давайте вместе разберёмся», «Сожалею, что так
                произошло. Давайте найдём решение…».
              </p>
            </Section>
          )}

          <Section
            icon={ShieldCheck}
            title="Чек-лист обработки негатива"
            subtitle={neg.requiresTask
              ? `Отмечено ${checkedCount} из ${checklist.length} · регламент компании`
              : `Профилактика и контроль · отмечено ${checkedCount} из ${checklist.length}`}
          >
            <div className="neg-checklist">
              {checklist.map((it) => {
                const isChecked = Boolean(checked[it.id]);
                return (
                  <label className={`neg-check-item ${isChecked ? 'is-done' : ''}`} key={it.id}>
                    <input
                      type="checkbox"
                      checked={isChecked}
                      onChange={() => toggleCheck(it.id)}
                    />
                    <span className="neg-check-box">
                      {isChecked ? <CheckCircle2 size={16} /> : <Circle size={16} />}
                    </span>
                    <span className="neg-check-content">
                      <span className="neg-check-label">{it.label}</span>
                      <span className="neg-check-hint">{it.hint}</span>
                      {it.autoNote ? <span className="neg-check-auto">По чату: {it.autoNote}</span> : null}
                    </span>
                  </label>
                );
              })}
            </div>
          </Section>

          {neg.requiresTask ? (
            <Section
              icon={FileText}
              title="Черновик задачи «Обработка негатива»"
              subtitle="Связанная задача из обращения · поля по инструкции «Оформить обработку негатива специалистом техподдержки»"
            >
              <div className="neg-task-draft">
                <div className="neg-draft-row">
                  <span>Контрагент</span>
                  <b>{taskDraft.contractor || '—'}</b>
                </div>
                <div className="neg-draft-row">
                  <span>Продукт Saby</span>
                  <b>{taskDraft.product || lineName || '—'}</b>
                </div>
                <div className="neg-draft-row">
                  <span>Ссылка на источник</span>
                  {safeTaskUrl ? (
                    <ChatOpenLink href={safeTaskUrl} target="_blank" rel="noreferrer">{safeTaskUrl}</ChatOpenLink>
                  ) : <b>—</b>}
                </div>
                <div className="neg-draft-block">
                  <span>Описание (черновик)</span>
                  <p>{taskDraft.descriptionSuggestion}</p>
                </div>
                <details className="neg-draft-fields">
                  <summary>Все поля задачи и правила заполнения</summary>
                  <ul className="neg-field-list">
                    {NEGATIVITY_TASK_FIELDS.map((f) => (
                      <li key={f.field}>
                        <b>{f.field}.</b> {f.description}
                        {f.example ? <span className="neg-field-example"> Пример: {f.example}</span> : null}
                      </li>
                    ))}
                  </ul>
                </details>
                <p className="neg-hint">
                  Отправьте задачу «На выполнение». Итог: оформлена проверка на обращение с негативом.
                </p>
              </div>
            </Section>
          ) : null}
        </div>
      </div>

      <div className="neg-footer">
        <span>Основание: {REGULATIONS_META.docs.slice(0, 3).join(' · ')} · общемировые практики снижения негатива</span>
      </div>
    </div>
  );
}

export function RegulationReference() {
  return (
    <div className="reg-ref">
      <div className="reg-ref-intro">
        <div>
          <h4>Регламенты компании по обработке негатива</h4>
          <p>
            Источник: «Энциклопедия специалиста ТП» (архивы <code>Энциклопедия специалиста ТП.kbase.zip</code> и{' '}
            <code>Энциклопедия специалиста ТП.kbase (1).zip</code> идентичны). Использованы документы:
          </p>
          <div className="reg-doc-chips">
            {REGULATIONS_META.docs.map((doc) => (
              <span className="reg-doc-chip" key={doc}>{doc}</span>
            ))}
          </div>
        </div>
      </div>
      <div className="reg-ref-grid">
        <div className="reg-block">
          <h5>Ключевые правила</h5>
          <ul className="reg-rule-list">
            {NEGATIVITY_RULES.map((rule) => <li key={rule}>{rule}</li>)}
          </ul>
          <h5 className="reg-block-sub">Стандарты качества чата</h5>
          <ul className="reg-rule-list">
            {QUALITY_STANDARDS.rules.map((rule) => <li key={rule}>{rule}</li>)}
          </ul>
          <details className="reg-accordion">
            <summary>Сценарии работы с негативом и рекомендованные фразы ({NEGATIVE_SCENARIOS.length})</summary>
            <div className="reg-scenario-list">
              {NEGATIVE_SCENARIOS.map((sc) => (
                <details className="reg-scenario" key={sc.id}>
                  <summary>{sc.title}</summary>
                  <p className="reg-scenario-situation">{sc.situation}</p>
                  {sc.actions?.length ? (
                    <ul>
                      {sc.actions.map((a, idx) => <li key={idx}>{a}</li>)}
                    </ul>
                  ) : null}
                  {sc.phrases?.length ? (
                    <div className="reg-scenario-phrases">
                      <b>Что говорить:</b>
                      {sc.phrases.map((p, idx) => <div key={idx}>{p}</div>)}
                    </div>
                  ) : null}
                </details>
              ))}
            </div>
          </details>
          <details className="reg-accordion">
            <summary>Запрещённые и нерекомендованные фразы ({FORBIDDEN_PHRASES.reduce((n, c) => n + c.phrases.length, 0)})</summary>
            <div className="reg-forbidden-list">
              {FORBIDDEN_PHRASES.map((cat) => (
                <div key={cat.id}>
                  <b>{cat.category}.</b> <span className="muted">{cat.hint}</span>
                  <div className="reg-forbidden-phrases">{cat.phrases.map((p) => <span key={p}>«{p}»</span>)}</div>
                </div>
              ))}
            </div>
          </details>
          <details className="reg-accordion">
            <summary>Чек-лист разбора негатива ({NEGATIVITY_CHECKLIST.length})</summary>
            <ol className="reg-check-list">
              {NEGATIVITY_CHECKLIST.map((it) => (
                <li key={it.id}><b>{it.label}.</b> {it.hint}</li>
              ))}
            </ol>
          </details>
        </div>
        <div className="reg-block">
          <h5>Общемировые практики снижения негатива в чатовой поддержке</h5>
          <div className="world-practice-list">
            {WORLD_PRACTICES.map((p) => (
              <details className="world-practice" key={p.id}>
                <summary>{p.title}</summary>
                <p>{p.description}</p>
                <ul>
                  {p.bullets.map((b, idx) => <li key={idx}>{b}</li>)}
                </ul>
              </details>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
