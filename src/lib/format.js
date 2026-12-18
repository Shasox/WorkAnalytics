const numberFormat = new Intl.NumberFormat('ru-RU');

export const fmtNum = (n) => numberFormat.format(Number(n) || 0);

export function pct(part, total) {
  if (!total) return 0;
  return Math.round((part / total) * 100);
}

export function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short', year: 'numeric' });
}

export function fmtDateShort(iso) {
  if (!iso) return '—';
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short' });
}

export function fmtRange(start, end) {
  if (!start && !end) return '—';
  if (!end || start === end) return fmtDate(start || end);
  if (start && end && start.slice(0, 7) === end.slice(0, 7)) {
    const d1 = new Date(`${start}T00:00:00`);
    const d2 = new Date(`${end}T00:00:00`);
    return `${d1.getDate()}–${d2.toLocaleDateString('ru-RU', { day: '2-digit', month: 'short', year: 'numeric' })}`;
  }
  return `${fmtDate(start)} — ${fmtDate(end)}`;
}

export function fmtDayLabel(day) {
  if (!day) return '—';
  const d = new Date(`${day}T00:00:00`);
  if (Number.isNaN(d.getTime())) return day;
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', weekday: 'short' });
}

export function fmtTime(ts) {
  // ts: "2026-09-22 18:19:59"
  return String(ts || '').slice(11, 16);
}

export function fmtDuration(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return '—';
  const s = Math.max(0, Math.round(Number(sec)));
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS ? `${m} мин ${remS} с` : `${m} мин`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  if (h < 24) return remM ? `${h} ч ${remM} мин` : `${h} ч`;
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return remH ? `${d} д ${remH} ч` : `${d} д`;
}

export function fmtDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('ru-RU', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function initials(name) {
  return String(name || '')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0] || '')
    .join('')
    .toUpperCase();
}
