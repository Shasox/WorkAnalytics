export const CATEGORY_META = {
  vacation: { label: 'Отпуска', short: 'Отпуск', color: '#34d399' },
  sick_leave: { label: 'Больничные', short: 'Больничный', color: '#fb7185' },
  timeoff: { label: 'Отгулы', short: 'Отгул', color: '#fbbf24' },
  downtime: { label: 'Простой', short: 'Простой', color: '#60a5fa' },
};

export const CATEGORY_KEYS = ['vacation', 'sick_leave', 'timeoff', 'downtime'];

export const CHAT_METRICS = {
  new: { label: 'Новые', color: '#60a5fa' },
  inProgress: { label: 'В работе', color: '#fbbf24' },
  unanswered: { label: 'Неотвеченные', color: '#fb7185' },
  answered: { label: 'Отвеченные', color: '#34d399' },
  completed: { label: 'Завершённые', color: '#a78bfa' },
  resumed: { label: 'Возобновлённые', color: '#fb923c' },
};

export const CHAT_METRIC_KEYS = ['new', 'inProgress', 'unanswered', 'answered', 'completed', 'resumed'];
