/**
 * Иерархия фильтров «Сводки» и «Чатов»: Направление → Линия → Группа.
 *
 * «Направление» — общее продуктовое разбиение; «Линия» — конкретная линия
 * поддержки. Под «Электронным документооборотом» собраны все линии: 1л ЭДО,
 * 2л ЭДО и БП, 2л ЭДО Ир, Премиум поддержка и 1л/2л EDI (прежнее отдельное
 * направление «Электронная отчётность» перенесено в линии ЭДО). Набор групп
 * в фильтре виджетов зависит от выбранной линии; служебные подразделения
 * («Администраторы», «Подключение роуминга», «Электронный документооборот»)
 * в фильтр групп не входят.
 */

export const OVERVIEW_DIRECTIONS = [
  { id: 'all', label: 'Все направления' },
  { id: 'edo', label: 'Электронный документооборот' },
];

const EDO_1L_GROUPS = [
  {
    value: 'Группа Старухина',
    label: 'Группа Старухина',
    mpspGroup: 'Группа Старухина',
    employeeGroups: ['Группа Старухина'],
    eventDepts: ['Группа Старухина'],
  },
  {
    value: 'Группа Бачурина',
    label: 'Группа Бачурина',
    mpspGroup: 'Группа Бачурина',
    employeeGroups: ['Группа Бачурина'],
    eventDepts: ['Группа Бачурина'],
  },
  {
    value: 'Группа Ситниковой',
    label: 'Группа Ситниковой',
    mpspGroup: 'Группа Ситниковой',
    employeeGroups: ['Группа Ситниковой'],
    eventDepts: ['Группа Ситниковой'],
  },
  {
    value: 'Группа Короткевич',
    label: 'Группа Короткевич',
    mpspGroup: 'Группа Короткевич',
    employeeGroups: ['Группа Короткевич'],
    eventDepts: ['Группа Короткевич'],
  },
  {
    value: 'Группа Колесова',
    label: 'Группа Колесова',
    mpspGroup: 'Группа Колесова',
    employeeGroups: ['Группа Колесова'],
    eventDepts: ['Группа Колесова'],
  },
];

const EDO_2L_GROUPS = [
  {
    value: 'ЭДО и БП',
    label: 'ЭДО и БП',
    mpspGroup: 'ЭДО и БП',
    employeeGroups: ['2ая линия ЭДО'],
    employeeDepts: ['ЭДО и БП'],
  },
  {
    value: 'Интеграционные решения',
    label: 'Интеграционные решения',
    mpspGroup: 'Интеграционные решения',
    employeeGroups: ['2ая линия ЭДО'],
    employeeDepts: ['Интеграционные решения ЮЗДО', '2ая линия ЭДО'],
  },
];

export const OVERVIEW_LINES = [
  {
    id: 'edo-1l',
    directionId: 'edo',
    label: '1л ЭДО',
    chatLineKey: 'channel,334073',
    defaultMpspGroup: null,
    employeeGroups: ['Группа Старухина', 'Группа Бачурина', 'Группа Ситниковой', 'Группа Короткевич', 'Группа Колесова'],
    eventDepts: [
      'Группа Старухина', 'Группа Бачурина', 'Группа Ситниковой', 'Группа Короткевич', 'Группа Колесова',
      'Ночники 1 линия', '1ая линия ночники ЭДО и EDI',
    ],
    groups: EDO_1L_GROUPS,
  },
  {
    id: 'edo-2l-bp',
    directionId: 'edo',
    label: '2л ЭДО и БП',
    chatLineKey: 'channel,2834849',
    defaultMpspGroup: '2л ЭДО и БП',
    employeeGroups: ['2ая линия ЭДО'],
    eventDepts: ['2ая линия ЭДО', '2ая линия ночники ЭДО и EDI'],
    groups: EDO_2L_GROUPS,
  },
  {
    id: 'edo-2l-ir',
    directionId: 'edo',
    label: '2л ЭДО Ир (интеграционные решения)',
    chatLineKey: 'channel,2834853',
    defaultMpspGroup: 'Интеграционные решения',
    employeeGroups: ['2ая линия ЭДО'],
    eventDepts: ['2ая линия ЭДО'],
    groups: [EDO_2L_GROUPS[1]],
  },
  {
    id: 'premium-edo',
    directionId: 'edo',
    label: 'Премиум поддержка ЭДО, ЭПД и EDI',
    chatLineKey: null,
    defaultMpspGroup: 'Премиум поддержка ЭДО, ЭПД и EDI',
    employeeGroups: ['Премиум поддержка ЭДО, ЭПД и EDI'],
    eventDepts: ['Премиум поддержка ЭДО, ЭПД и EDI'],
    groups: [
      {
        value: 'Премиум поддержка ЭДО, ЭПД и EDI',
        label: 'Премиум поддержка ЭДО, ЭПД и EDI',
        mpspGroup: 'Премиум поддержка ЭДО, ЭПД и EDI',
        employeeGroups: ['Премиум поддержка ЭДО, ЭПД и EDI'],
        eventDepts: ['Премиум поддержка ЭДО, ЭПД и EDI'],
      },
    ],
  },
  {
    id: 'edi-1l',
    directionId: 'edo',
    label: '1л EDI',
    chatLineKey: null,
    defaultMpspGroup: 'EDI',
    employeeGroups: ['EDI'],
    eventDepts: ['EDI', '1ая линия EDI'],
    groups: [
      {
        value: '1ая линия EDI',
        label: '1ая линия EDI',
        mpspGroup: 'EDI',
        employeeGroups: ['EDI'],
        employeeDepts: ['1ая линия EDI', 'EDI', 'Малинин Антон (стажеры)'],
      },
    ],
  },
  {
    id: 'edi-2l',
    directionId: 'edo',
    label: '2л EDI',
    chatLineKey: null,
    defaultMpspGroup: 'EDI',
    employeeGroups: ['EDI'],
    eventDepts: ['EDI'],
    groups: [
      {
        value: '2ая линия EDI',
        label: '2ая линия EDI',
        mpspGroup: 'EDI',
        employeeGroups: ['EDI'],
        employeeDepts: ['2ая линия EDI'],
      },
    ],
  },
];

export const DEFAULT_DIRECTION_ID = 'edo';
export const DEFAULT_LINE_ID = 'edo-1l';

export function normalizeDirectionId(value) {
  return OVERVIEW_DIRECTIONS.some((d) => d.id === value) ? value : DEFAULT_DIRECTION_ID;
}

export function linesForDirection(directionId) {
  const id = normalizeDirectionId(directionId);
  if (id === 'all') return OVERVIEW_LINES;
  const list = OVERVIEW_LINES.filter((line) => line.directionId === id);
  return list.length ? list : OVERVIEW_LINES;
}

/** Принимает id линии или старый ключ линии чатов (`channel,334073`). */
export function normalizeLineId(value, directionId = 'all') {
  const allowed = linesForDirection(directionId);
  const byId = allowed.find((line) => line.id === value);
  if (byId) return byId.id;
  const byChatKey = allowed.find((line) => line.chatLineKey && line.chatLineKey === value);
  if (byChatKey) return byChatKey.id;
  return allowed[0]?.id || DEFAULT_LINE_ID;
}

export function getOverviewLine(lineId) {
  return OVERVIEW_LINES.find((line) => line.id === lineId) || OVERVIEW_LINES[0];
}

/** Линия каталога «Направление → Линия» по ключу мониторируемой чатовой линии. */
export function getOverviewLineByChatKey(chatLineKey) {
  const key = String(chatLineKey || '').trim();
  if (!key) return null;
  return OVERVIEW_LINES.find((line) => line.chatLineKey && line.chatLineKey === key) || null;
}

export function getDirectionLabel(directionId) {
  return (OVERVIEW_DIRECTIONS.find((d) => d.id === directionId) || OVERVIEW_DIRECTIONS[0]).label;
}

/** Карта «ФИО → группа реестра и подразделение» для сопоставления событий отсутствий. */
export function buildEmployeeScopeLookup(employeeGroups = []) {
  const map = new Map();
  for (const group of employeeGroups || []) {
    for (const emp of group.employees || []) {
      if (emp?.name && !map.has(emp.name)) {
        map.set(emp.name, { group: group.name, dept: emp.dept || group.name });
      }
    }
  }
  return map;
}

function eventMatchesLine(event, line, employeeByName) {
  const dept = String(event?.dept || '').trim();
  if (dept && (line.eventDepts || []).includes(dept)) return true;
  const emp = employeeByName.get(event?.name);
  if (emp && (line.employeeGroups || []).includes(emp.group)) return true;
  return false;
}

function eventMatchesGroup(event, group, employeeByName) {
  const dept = String(event?.dept || '').trim();
  if (dept && (group.eventDepts || []).includes(dept)) return true;
  const emp = employeeByName.get(event?.name);
  if (!emp) return false;
  if (group.employeeGroups?.length && !group.employeeGroups.includes(emp.group)) return false;
  if (group.employeeDepts?.length) return group.employeeDepts.includes(emp.dept);
  return Boolean(group.employeeGroups?.length);
}

export function filterEventsForScope(events, line, group, employeeByName) {
  const list = events || [];
  return list.filter((event) => {
    if (!eventMatchesLine(event, line, employeeByName)) return false;
    return group ? eventMatchesGroup(event, group, employeeByName) : true;
  });
}

function deptNameOfEvent(event, employeeByName) {
  const dept = String(event?.dept || '').trim();
  if (dept) return dept;
  return employeeByName.get(event?.name)?.group || 'Без подразделения';
}

/** Пересобирает статистику по подразделениям из отфильтрованных событий отсутствий. */
export function buildDeptStatsForEvents(events, originalDeptStats = [], employeeByName = new Map()) {
  const originalEmployees = new Map();
  for (const stat of originalDeptStats || []) {
    if (stat?.name) originalEmployees.set(stat.name, Number(stat.employees) || 0);
  }
  const map = new Map();
  for (const event of events || []) {
    const name = deptNameOfEvent(event, employeeByName);
    if (!map.has(name)) {
      map.set(name, {
        name,
        names: new Set(),
        events: 0,
        vacation: 0,
        sick_leave: 0,
        timeoff: 0,
        downtime: 0,
      });
    }
    const rec = map.get(name);
    rec.events += 1;
    rec.names.add(event?.name || '');
    const key = event?.category;
    if (key === 'vacation' || key === 'sick_leave' || key === 'timeoff' || key === 'downtime') {
      rec[key] += 1;
    }
  }
  return [...map.values()]
    .map(({ names, ...rec }) => ({
      ...rec,
      employees: originalEmployees.get(rec.name) || names.size,
    }))
    .sort((a, b) => (
      b.events - a.events
      || b.employees - a.employees
      || a.name.localeCompare(b.name, 'ru')
    ));
}
