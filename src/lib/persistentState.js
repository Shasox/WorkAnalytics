import { useCallback, useState } from 'react';

/**
 * Сохранение состояния фильтров между переключениями разделов и перезагрузкой
 * вкладки браузера. Значения живут в sessionStorage (в пределах вкладки) и в
 * памяти модуля — чтобы возврат на «Сводку» или «Чаты» не сбрасывал фильтры.
 */
const STORAGE_PREFIX = 'workanalytics:filters:';
const memory = new Map();

export function readPersistedValue(key, initialValue) {
  if (memory.has(key)) return memory.get(key);
  try {
    const raw = window.sessionStorage.getItem(STORAGE_PREFIX + key);
    if (raw != null) {
      const parsed = JSON.parse(raw);
      memory.set(key, parsed);
      return parsed;
    }
  } catch {
    // sessionStorage может быть недоступен (приватный режим/ограничения)
  }
  const initial = typeof initialValue === 'function' ? initialValue() : initialValue;
  memory.set(key, initial);
  return initial;
}

export function writePersistedValue(key, value) {
  memory.set(key, value);
  try {
    window.sessionStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
  } catch {
    // игнорируем ошибки квоты/недоступности хранилища
  }
}

export function usePersistentState(key, initialValue) {
  const [value, setValue] = useState(() => readPersistedValue(key, initialValue));
  const setPersistentValue = useCallback((next) => {
    setValue((prev) => {
      const resolved = typeof next === 'function' ? next(prev) : next;
      writePersistedValue(key, resolved);
      return resolved;
    });
  }, [key]);
  return [value, setPersistentValue];
}
