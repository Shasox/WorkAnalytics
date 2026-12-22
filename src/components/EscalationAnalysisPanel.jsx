import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  ExternalLink,
  FileText,
  Link2,
  ListChecks,
  Loader2,
  MessageCircle,
  Search,
  ShieldAlert,
} from 'lucide-react';
import { Card, CardHeader } from './ui';
import { usePersistentState } from '../lib/persistentState';

function fmtEscTime(value) {
  if (!value) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(value));
  return m ? `${m[3]}.${m[2]} ${m[4]}:${m[5]}` : String(value);
}

function stepStatusText(step) {
  if (step.matched) return `Отработан в чате 1л · шаг ${step.index}`;
  if (step.skipped) return 'Не дошёл';
  return 'Не отработан';
}

function AnalysisResult({ analysis }) {
  const { doc, script, recommendations, chat, evaluation, verdict } = analysis;
  const steps = evaluation?.steps || [];
  const clientDialog = (chat?.dialog || []).filter((item) => item?.type === 'message');
  const operatorDialog = clientDialog.filter((item) => item.role === 'operator');
  const matchedCount = steps.filter((step) => step.matched).length;
  return (
    <div className="esc-result">
      <section className={`esc-verdict ${verdict?.premature ? 'is-warn' : 'is-ok'}`}>
        <div className="esc-verdict-head">
          <span className="esc-verdict-icon">
            {verdict?.premature ? <ShieldAlert size={22} /> : <CheckCircle2 size={22} />}
          </span>
          <div>
            <div className="esc-verdict-label">Вывод анализа</div>
            <div className="esc-verdict-cause">{verdict?.cause || '—'}</div>
          </div>
        </div>
        {verdict?.summary ? <p className="esc-verdict-summary">{verdict.summary}</p> : null}
        <div className="esc-verdict-meta">
          <span className="esc-pill is-accent">Пройдено шагов: {matchedCount} из {evaluation?.totalSteps || steps.length}</span>
          {verdict?.missedStep ? (
            <span className="esc-pill is-warn">Не дошёл до шага {verdict.missedStep}</span>
          ) : null}
          {chat?.escalationAt ? (
            <span className="esc-pill">Эскалация: {fmtEscTime(chat.escalationAt)}</span>
          ) : null}
          {recommendations?.source ? (
            <span className="esc-pill" title={recommendations.source}>Шаги: {recommendations.source}</span>
          ) : null}
        </div>
      </section>

      <div className="esc-grid">
        <section className="esc-block">
          <h3 className="esc-block-title"><FileText size={16} /> Обращение</h3>
          <div className="esc-kv">
            <span>Номер и дата</span>
            <b>{doc?.title || `Обращение №${doc?.number || '—'} от ${doc?.date || '—'}`}</b>
          </div>
          <div className="esc-kv">
            <span>Вид обращения (скрипт)</span>
            <b>{doc?.appealType || '—'}</b>
          </div>
          <div className="esc-kv">
            <span>С чем обратился клиент</span>
            <b className="esc-pre">{doc?.clientQuestion || '—'}</b>
          </div>
          <div className="esc-kv">
            <span>Решение</span>
            <b>{doc?.solution || '—'}</b>
          </div>
          <div className="esc-links">
            {doc?.url ? (
              <a href={doc.url} target="_blank" rel="noopener noreferrer">
                <ExternalLink size={13} /> Открыть обращение
              </a>
            ) : null}
            {doc?.chatUrl ? (
              <a href={doc.chatUrl} target="_blank" rel="noopener noreferrer">
                <MessageCircle size={13} /> Чат 1л {doc.chatUuid ? `· ${doc.chatUuid.slice(0, 8)}…` : ''}
              </a>
            ) : null}
            {doc?.faqUrl ? (
              <a href={doc.faqUrl} target="_blank" rel="noopener noreferrer">
                <Link2 size={13} /> База знаний Saby
              </a>
            ) : null}
          </div>
        </section>

        <section className="esc-block">
          <h3 className="esc-block-title"><MessageCircle size={16} /> Ответ 2-й линии в «Ленте»</h3>
          {doc?.secondLineAnswer ? (
            <>
              <div className="esc-author">
                <b>{doc.secondLineAuthor || 'Автор ответа'}</b>
                {doc.secondLineDate ? <span>{doc.secondLineDate}</span> : null}
                <span className="esc-tag">при переводе в «Завершение»</span>
              </div>
              <div className="esc-answer-text">{doc.secondLineAnswer}</div>
            </>
          ) : (
            <div className="esc-muted">В «Ленте» обращения не найден комментарий 2-й линии.</div>
          )}
          {(doc?.lentaComments || []).length > 1 ? (
            <details className="esc-details esc-details-inline">
              <summary>Все комментарии «Ленты» ({doc.lentaComments.length})</summary>
              <div className="esc-sub-list">
                {doc.lentaComments.map((comment, idx) => (
                  <div className="esc-sub-item" key={`${comment.author}-${comment.date}-${idx}`}>
                    <b>{comment.author || 'Автор'}</b> <span>{comment.date || ''}</span>
                    <div className="esc-pre">{comment.text}</div>
                  </div>
                ))}
              </div>
            </details>
          ) : null}
        </section>
      </div>

      <section className="esc-block">
        <h3 className="esc-block-title">
          <ListChecks size={16} /> Шаги решения
          <span className="esc-block-meta">
            {recommendations?.source || 'рекомендации'} · шагов: {recommendations?.steps?.length || steps.length}
          </span>
        </h3>
        {steps.length ? (
          <ol className="esc-steps">
            {steps.map((step) => (
              <li
                key={step.index}
                className={`esc-step ${step.matched ? 'is-done' : step.skipped ? 'is-skipped' : 'is-missing'}`}
              >
                <div className="esc-step-head">
                  <span className="esc-step-num">{step.index}</span>
                  <span className="esc-step-text">{step.text}</span>
                  <span className="esc-step-status">{stepStatusText(step)}</span>
                </div>
                {step.matched ? (
                  <div className="esc-step-evidence">
                    <CheckCircle2 size={13} />
                    <span>
                      {fmtEscTime(step.matchedAt)}{step.matchedBy ? ` · ${step.matchedBy}` : ''}: «{step.evidence}»
                    </span>
                  </div>
                ) : null}
                {!step.matched && !step.skipped ? (
                  <div className="esc-step-missing">
                    В чате 1л до эскалации этот шаг не подтверждён — сотрудник 1л остановился раньше и передал чат на 2-ю линию.
                  </div>
                ) : null}
              </li>
            ))}
          </ol>
        ) : (
          <div className="esc-muted">Шаги решения не выделены — заполните поле «Дополнительные рекомендации».</div>
        )}
        {recommendations?.text ? (
          <details className="esc-details esc-details-inline">
            <summary>Текст рекомендаций, по которому выполнен анализ</summary>
            <div className="esc-recommendations-text">{recommendations.text}</div>
          </details>
        ) : null}
      </section>

      {(evaluation?.offScriptMessages || []).length ? (
        <details className="esc-details">
          <summary>
            <AlertTriangle size={14} /> Сообщения 1л вне шагов рекомендаций ({evaluation.offScriptMessages.length})
          </summary>
          <div className="esc-sub-list">
            {evaluation.offScriptMessages.map((msg, idx) => (
              <div className="esc-sub-item" key={`${msg.index}-${idx}`}>
                <div className="esc-sub-head">
                  <b>{msg.author || 'Оператор 1л'}</b>
                  <span>{fmtEscTime(msg.at)}</span>
                  {msg.afterReachedStep ? <span className="esc-tag">после шага {msg.afterReachedStep}</span> : null}
                </div>
                <div className="esc-pre">{msg.text}</div>
              </div>
            ))}
          </div>
        </details>
      ) : null}

      <section className="esc-block">
        <h3 className="esc-block-title">
          <MessageCircle size={16} /> Диалог 1л до эскалации
          <span className="esc-block-meta">
            клиент: {chat?.clientName || '—'} · операторы 1л: {(chat?.operators || []).join(', ') || '—'} · сообщений операторов: {operatorDialog.length}
          </span>
        </h3>
        {chat?.escalationAt ? (
          <div className="esc-escalation-note">
            Передача на 2-ю линию: <b>{fmtEscTime(chat.escalationAt)}</b>
            {chat.escalationChannel ? ` · канал ${chat.escalationChannel}` : ''}
            {verdict?.missedStepText ? ` · не дошёл до шага ${verdict.missedStep}: «${verdict.missedStepText}»` : ''}
          </div>
        ) : (
          <div className="esc-muted">В событиях чата не найдено событие передачи на 2-ю линию.</div>
        )}
        <div className="esc-dialog">
          {(chat?.dialog || []).map((item, idx) => (
            item.type === 'message' ? (
              <div className={`esc-msg is-${item.role || 'operator'}`} key={`${idx}-${item.at}`}>
                <div className="esc-msg-head">
                  <span>{item.role === 'client' ? 'Клиент' : 'Оператор 1л'}{item.author ? ` · ${item.author}` : ''}</span>
                  <time>{fmtEscTime(item.at)}</time>
                </div>
                <div className="esc-msg-text">{item.text}</div>
              </div>
            ) : (
              <div className="esc-sys" key={`${idx}-${item.at}`}>
                <span>{fmtEscTime(item.at)}</span> {item.text}
              </div>
            )
          ))}
        </div>
      </section>

      {script ? (
        <details className="esc-details">
          <summary>
            <ClipboardList size={14} /> Скрипт Saby: {script.name || 'без названия'} ({script.steps?.length || 0} узлов)
          </summary>
          <div className="esc-script-steps">
            {(script.steps || []).map((step, idx) => (
              <div className="esc-script-step" key={`${step.name}-${idx}`}>
                <b>{step.order != null ? `${step.order}. ` : ''}{step.name}</b>
                {step.description ? <div className="esc-pre">{step.description}</div> : null}
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}

export default function EscalationAnalysisPanel() {
  const [docUrl, setDocUrl] = usePersistentState('works.escalation.docUrl', '');
  const [recommendations, setRecommendations] = usePersistentState('works.escalation.recommendations', '');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);

  const handleSubmit = async (event) => {
    event.preventDefault();
    const url = String(docUrl || '').trim();
    if (!url) {
      setError('Вставьте ссылку на обращение вида https://online.saby.ru/doc/<uuid>');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/escalation/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docUrl: url, recommendations }),
      });
      let json = null;
      try { json = await res.json(); } catch { /* ignore */ }
      if (!res.ok || !json?.ok) {
        throw new Error(json?.error || `Не удалось выполнить анализ (HTTP ${res.status})`);
      }
      setResult(json);
    } catch (err) {
      setError(String(err?.message || err || 'Не удалось выполнить анализ эскалации'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Card className="table-card escalation-card">
      <CardHeader
        title="Эскалация — анализ корректности"
        subtitle="Вставьте ссылку на обращение Saby: разберём «Вид обращения» (скрипт), ответ 2-й линии в «Ленте», шаги решения и диалог 1л до передачи на 2-ю линию"
      />
      <form className="esc-form" onSubmit={handleSubmit}>
        <label className="esc-field">
          <span className="esc-field-label">Ссылка на обращение</span>
          <div className="esc-input-wrap">
            <Link2 size={15} />
            <input
              type="text"
              inputMode="url"
              value={docUrl}
              onChange={(event) => setDocUrl(event.target.value)}
              placeholder="https://online.saby.ru/doc/01a2882b-c4dc-7887-8674-a8f1b2cc14a1"
              spellCheck={false}
              autoComplete="off"
              disabled={loading}
            />
          </div>
          <span className="esc-field-hint">
            В обращении должна быть ссылка на чат вида https://online.saby.ru/consultations/&lt;uuid&gt;.
          </span>
        </label>
        <label className="esc-field">
          <span className="esc-field-label">Дополнительные рекомендации</span>
          <textarea
            value={recommendations}
            onChange={(event) => setRecommendations(event.target.value)}
            placeholder="Вставьте шаги решения (нумерованный список или текст). Если оставить поле пустым — возьмём «Дополнительные рекомендации» из обращения или ответ 2-й линии в «Ленте»."
            rows={5}
            disabled={loading}
          />
          <span className="esc-field-hint">
            По этому тексту определяются шаги решения; затем они сопоставляются с сообщениями операторов 1л до эскалации.
          </span>
        </label>
        <div className="esc-form-actions">
          <button type="submit" className="btn-primary esc-submit" disabled={loading}>
            {loading ? <Loader2 size={15} className="spin" /> : <Search size={15} />}
            {loading ? 'Анализируем…' : 'Проанализировать'}
          </button>
          {result ? (
            <button type="button" className="btn-ghost" onClick={() => { setResult(null); setError(''); }} disabled={loading}>
              Очистить результат
            </button>
          ) : null}
        </div>
      </form>
      {error ? (
        <div className="esc-error" role="alert">
          <AlertTriangle size={16} /> {error}
        </div>
      ) : null}
      {result ? <AnalysisResult analysis={result} /> : null}
    </Card>
  );
}
