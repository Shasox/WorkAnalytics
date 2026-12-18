/**
 * Конфигурация контролируемых линий контакт-центра Saby.
 *
 * Папки линий найдены через ServiceContractChannel.FullTree:
 *   - «1-я линия ЭДО» — папка `channel,334073` (каналы из sbor.py; оставлены
 *     для совместимости с историей и прежними срезами);
 *   - «2л ЭДО и БП» — папка `channel,2834849` в дереве «2-я линия» → «Электронный
 *     документооборот»;
 *   - «2л ЭДО Ир (интеграционные решения)» — папка `channel,2834853`.
 *
 * Для линий 2-й ступени фильтр `executor_parent` принимает саму папку линии:
 * очередь, чаты операторов и реестр завершённых ограничиваются только этой линией.
 */
export const CHAT_LINES = [
  {
    key: 'channel,334073',
    name: '1-я линия ЭДО',
    folder: 'channel,334073',
    channels: [
      'channel,334073',
      'channel,3075843',
      'channel,3075836',
      'channel,3075824',
    ],
  },
  {
    key: 'channel,2834849',
    name: '2л ЭДО и БП',
    folder: 'channel,2834849',
    channels: ['channel,2834849'],
  },
  {
    key: 'channel,2834853',
    name: '2л ЭДО Ир (интеграционные решения)',
    folder: 'channel,2834853',
    channels: ['channel,2834853'],
  },
];

export const CHAT_LINE = CHAT_LINES[0];
export const DEFAULT_CHAT_LINE_KEY = CHAT_LINE.folder;

export function getChatLine(lineKey) {
  const key = String(lineKey || '').trim();
  return CHAT_LINES.find((line) => line.key === key || line.folder === key) || CHAT_LINE;
}

/** Ключ линии для снимка истории: старые снимки без lineKey относятся к 1-й линии. */
export function lineKeyOfSnapshot(snapshot) {
  const key = snapshot?.lineKey || snapshot?.lineFolder || snapshot?.line?.key || '';
  return getChatLine(key).key;
}
