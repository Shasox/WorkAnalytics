import { useRef, useState } from 'react';
import { Paperclip, Plus, X } from 'lucide-react';
import {
  fmtWorkFileSize,
  isWorkHttpUrl,
  normalizeWorkLinkUrl,
  uploadWorkFile,
} from '../lib/works';

/**
 * Форма проработки проблемного чата (используется в модальном окне МПСП и при
 * редактировании в разделе «Задачи → Проработки»):
 *   Причина, Мера, ссылки «Название — Ссылка» (например, «Звонок — https://…»)
 *   и прикреплённые файлы.
 */
export default function WorkEditor({
  initial = null,
  onSave,
  onCancel = null,
  saveLabel = 'Сохранить проработку',
  onCancelLabel = 'Отмена',
}) {
  const [reason, setReason] = useState(() => String(initial?.reason || ''));
  const [measure, setMeasure] = useState(() => String(initial?.measure || ''));
  const [links, setLinks] = useState(() => (
    Array.isArray(initial?.links) && initial.links.length
      ? initial.links.map((link) => ({ title: String(link?.title || ''), url: String(link?.url || '') }))
      : []
  ));
  const [attachments, setAttachments] = useState(() => (
    Array.isArray(initial?.attachments)
      ? initial.attachments.map((file) => ({ ...file }))
      : []
  ));
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const fileInputRef = useRef(null);

  const addLink = () => {
    setError('');
    setLinks((prev) => [...prev, { title: '', url: '' }]);
  };

  const updateLink = (index, patch) => {
    setLinks((prev) => prev.map((link, i) => (i === index ? { ...link, ...patch } : link)));
  };

  const removeLink = (index) => {
    setLinks((prev) => prev.filter((_, i) => i !== index));
  };

  const handleFiles = async (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (!files.length) return;
    setError('');
    setUploading(true);
    try {
      const uploaded = [];
      for (const file of files) {
        // Последовательная загрузка, чтобы не перегружать локальный API.
        // eslint-disable-next-line no-await-in-loop
        const saved = await uploadWorkFile(file);
        uploaded.push(saved);
      }
      setAttachments((prev) => [...prev, ...uploaded]);
    } catch (err) {
      setError(String(err?.message || err || 'Не удалось загрузить файл'));
    } finally {
      setUploading(false);
    }
  };

  const removeAttachment = (file) => {
    setAttachments((prev) => prev.filter((item) => (
      (item.id || item.url || item.name) !== (file.id || file.url || file.name)
    )));
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError('');
    const reasonText = reason.trim();
    const measureText = measure.trim();
    if (!reasonText) {
      setError('Укажите причину');
      return;
    }
    if (!measureText) {
      setError('Укажите меру');
      return;
    }
    const preparedLinks = [];
    for (let i = 0; i < links.length; i += 1) {
      const title = String(links[i].title || '').trim();
      const rawUrl = String(links[i].url || '').trim();
      if (!title && !rawUrl) continue;
      if (!title) {
        setError(`Укажите название ссылки №${i + 1} (например, «Звонок»)`);
        return;
      }
      if (!rawUrl) {
        setError(`Укажите ссылку №${i + 1} для «${title}»`);
        return;
      }
      const url = normalizeWorkLinkUrl(rawUrl);
      if (!isWorkHttpUrl(url)) {
        setError(`Ссылка №${i + 1} должна начинаться с http:// или https://`);
        return;
      }
      preparedLinks.push({ title, url });
    }
    setSaving(true);
    try {
      await onSave({
        reason: reasonText,
        measure: measureText,
        links: preparedLinks,
        attachments,
      });
    } catch (err) {
      setError(String(err?.message || err || 'Не удалось сохранить проработку'));
    } finally {
      setSaving(false);
    }
  };

  const disabled = saving || uploading;

  return (
    <form className="work-form" onSubmit={handleSubmit}>
      <div className="work-form-row">
        <label className="work-field">
          <span className="work-field-label">Причина</span>
          <textarea
            className="work-textarea"
            rows={2}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="Почему чат не уложился в цель / что пошло не так"
            disabled={saving}
          />
        </label>
        <label className="work-field">
          <span className="work-field-label">Мера</span>
          <textarea
            className="work-textarea"
            rows={2}
            value={measure}
            onChange={(event) => setMeasure(event.target.value)}
            placeholder="Что сделано или будет сделано для устранения причины"
            disabled={saving}
          />
        </label>
      </div>

      <div className="work-field">
        <div className="work-field-head">
          <span className="work-field-label">Ссылки</span>
          <button type="button" className="work-small-btn" onClick={addLink} disabled={disabled}>
            <Plus size={12} /> Добавить ссылку
          </button>
        </div>
        {links.length ? (
          <div className="work-links">
            {links.map((link, index) => (
              <div className="work-link-row" key={`link-${index}`}>
                <input
                  className="work-input work-link-title"
                  type="text"
                  value={link.title}
                  onChange={(event) => updateLink(index, { title: event.target.value })}
                  placeholder="Название (например, Звонок)"
                  aria-label={`Название ссылки ${index + 1}`}
                  disabled={saving}
                />
                <span className="work-link-dash">—</span>
                <input
                  className="work-input work-link-url"
                  type="text"
                  value={link.url}
                  onChange={(event) => updateLink(index, { url: event.target.value })}
                  placeholder="https://..."
                  aria-label={`Ссылка ${index + 1}`}
                  disabled={saving}
                />
                <button
                  type="button"
                  className="work-icon-btn"
                  onClick={() => removeLink(index)}
                  disabled={saving}
                  title="Удалить ссылку"
                  aria-label="Удалить ссылку"
                >
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="work-hint">Добавьте ссылки в формате «Звонок — ссылка».</div>
        )}
      </div>

      <div className="work-field">
        <div className="work-field-head">
          <span className="work-field-label">Файлы</span>
          <button
            type="button"
            className="work-small-btn"
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled}
          >
            <Paperclip size={12} /> {uploading ? 'Загрузка…' : 'Прикрепить файл'}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="work-file-input"
            onChange={handleFiles}
            tabIndex={-1}
          />
        </div>
        {attachments.length ? (
          <div className="work-attachments">
            {attachments.map((file) => (
              <span className="work-attachment" key={file.id || file.url || file.name}>
                <a href={file.url} target="_blank" rel="noopener noreferrer">{file.name || 'Файл'}</a>
                <em>{fmtWorkFileSize(file.size)}</em>
                <button
                  type="button"
                  className="work-icon-btn"
                  onClick={() => removeAttachment(file)}
                  disabled={saving}
                  title="Убрать файл"
                  aria-label="Убрать файл"
                >
                  <X size={12} />
                </button>
              </span>
            ))}
          </div>
        ) : (
          <div className="work-hint">
            Файл сохранится в проработке и будет доступен в «Задачи → Проработки».
          </div>
        )}
      </div>

      {error ? <div className="work-error" role="alert">{error}</div> : null}

      <div className="work-actions">
        <button type="submit" className="work-save-btn" disabled={disabled}>
          {saving ? 'Сохранение…' : saveLabel}
        </button>
        {onCancel ? (
          <button type="button" className="work-cancel-btn" onClick={onCancel} disabled={saving}>
            {onCancelLabel}
          </button>
        ) : null}
      </div>
    </form>
  );
}
