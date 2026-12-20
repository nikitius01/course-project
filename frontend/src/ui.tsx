import { createContext, useContext, useState, useRef, useEffect, type ReactNode } from 'react';
import { QueryClient, useQuery } from '@tanstack/react-query';
import type { UserProfile } from '../../shared/auth';
import { X } from 'lucide-react';

export type Row = Record<string, any>;

export const client = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: 15000, refetchOnWindowFocus: true } },
});

export const User = createContext<UserProfile>(null!);
export const useUser = () => useContext(User);
export const demo = document.documentElement.dataset.demo === 'true';
export let csrf = '';

export const token = (s: string) => {
  csrf = s;
};

export const roles: Row = {
  STUDENT: 'Студент',
  TEACHER: 'Преподаватель',
  DISPATCHER: 'Диспетчер',
  ADMIN: 'Администратор',
};

export { lessons } from '../../shared/lessons';

export const rooms: Row = {
  GENERAL: 'Обычная',
  LECTURE: 'Лекционная',
  COMPUTER: 'Компьютерный класс',
  SPORT: 'Спортзал',
  LAB: 'Лаборатория',
};

export const states: Row = {
  DRAFT: 'Черновик',
  ARCHIVED: 'Архив',
  PUBLISHED: 'Опубликовано',
  QUEUED: 'В очереди',
  RUNNING: 'Идёт расчёт',
  COMPLETED: 'Готово',
  PARTIAL: 'Заполнено частично',
  FAILED: 'Ошибка',
  TIMED_OUT: 'Время истекло',
  CANCELLED: 'Остановлено',
  NO_TEACHER_PERMISSION: 'Нет преподавателя с допуском',
  NO_SUITABLE_ROOM: 'Нет подходящей аудитории',
  RESOURCE_CONFLICT: 'Ресурсы заняты',
  EMPTY_GROUP: 'Нет студентов',
  NO_FUTURE_SLOTS: 'Нет будущих пар',
  STALE_INPUT: 'Данные изменились',
  PIN_CONFLICT: 'Конфликт закреплений',
  ROOM_BUSY: 'Аудитория занята',
  TEACHER_BUSY: 'Преподаватель занят',
  GROUP_BUSY: 'Группа занята',
  ROOM_CAPACITY: 'Не хватает мест',
  ROOM_TYPE: 'Не подходит тип',
  TEACHER_UNAVAILABLE: 'Преподаватель недоступен',
  HISTORY_CHANGED: 'Изменены прошедшие занятия',
  EMPTY_SCHEDULE: 'Нет занятий',
  STALE_VALIDATION: 'Повторите проверку публикации',
  PUBLICATION_CONFLICT: 'Проверьте конфликты публикации',
};

export const explain = (e: Row) =>
  [
    states[e.code] || e.message || e.code,
    e.date,
    e.slotId ? 'пара ' + e.slotId : '',
    e.details?.missing ? 'не хватает ' + e.details.missing + ' мест' : '',
    e.action,
  ]
    .filter(Boolean)
    .join(' · ');

export async function api(
  path: string,
  method = 'GET',
  body?: unknown,
  tag?: string,
  key?: string,
): Promise<Row> {
  const res = await fetch(path.startsWith('/demo/') ? path : '/api/v1/' + path, {
    method,
    headers: {
      ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(tag ? { 'If-Match': tag } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  }).catch((cause) => {
    throw new Error('Не удалось связаться с сервером. Проверьте подключение.', { cause });
  });
  const data = res.status === 204 ? {} : await res.json();
  if (!res.ok) {
    if (
      res.status === 401 &&
      path !== 'session' &&
      data.code !== 'CURRENT_PASSWORD_INVALID' &&
      !path.startsWith('/demo/')
    ) {
      window.dispatchEvent(new Event('expired'));
    }

    throw Object.assign(
      Error(
        data.conflicts?.length
          ? data.conflicts.map(explain).join(' • ')
          : explain(data) || 'Ошибка соединения',
      ),
      { status: res.status, code: data.code },
    );
  }

  return { ...data, etag: res.headers.get('etag') };
}

export const query = (args: Row) =>
  new URLSearchParams(
    Object.entries(args)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => [k, String(v)]),
  ).toString();

export async function all(path: string) {
  const rows: Row[] = [];
  let cursor;
  do {
    const page = await api(path + (path.includes('?') ? '&' : '?') + query({ limit: 100, cursor }));
    rows.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);

  return rows;
}

export function useData(path: string, interval = false) {
  const u = useUser();
  return useQuery({
    queryKey: [u.id, path],
    enabled: !!path,
    refetchOnMount: 'always',
    queryFn: () => api(path),
    refetchInterval: interval
      ? (q) => (['RUNNING', 'QUEUED'].includes(q.state.data?.status) ? 2000 : false)
      : false,
  });
}

export const Look = createContext<Record<string, Row[]>>({});
export const useLook = () => useContext(Look);

export const label = (rows: Row[], id: unknown) =>
  rows?.find((r) => r.id === String(id))?.label || id || '—';

export const opts = (dict: Row) => Object.entries(dict).map(([id, label]) => ({ id, label }));
export const days = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
export const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Minsk' });

export const add = (date: string, n: number) =>
  new Date(Date.parse(date) + 86400000 * n).toISOString().slice(0, 10);

export const monday = (d: string) => add(d, -((new Date(d).getUTCDay() + 6) % 7));

export const fmt = (
  d: string,
  options: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' },
) => (d ? new Date(d).toLocaleDateString('ru-RU', { ...options, timeZone: 'Europe/Minsk' }) : '—');

export const stamp = (d: string) =>
  fmt(d, { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export const fields = (f: HTMLFormElement) =>
  Object.fromEntries(new FormData(f)) as Record<string, string>;

export function Select({
  title,
  items,
  blank,
  ...props
}: {
  title: string;
  items: Row[];
  blank?: string;
} & React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <label>
      {title}
      <select {...props}>
        {blank !== undefined && <option value="">{blank}</option>}
        {items?.map((r) => (
          <option key={r.id} value={r.id}>
            {r.label || r.name || r.fullName || r.id}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Modal({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    d.showModal();

    return () => d.close();
  }, []);

  return (
    <dialog ref={ref} onCancel={close} aria-label={title}>
      <header>
        <h2>{title}</h2>
        <button className="icon" aria-label="Закрыть" onClick={close}>
          <X />
        </button>
      </header>
      {children}
    </dialog>
  );
}

export function Status({ q }: { q: any }) {
  return q.error ? (
    <div className="error">
      {q.error.message} <button onClick={() => q.refetch()}>Повторить</button>
    </div>
  ) : q.isLoading ? (
    <p role="status">Загрузка…</p>
  ) : null;
}

export function useAction() {
  const [error, set] = useState(''),
    [busy, wait] = useState(false),
    lock = useRef(false);

  async function run(task: () => Promise<unknown>) {
    if (lock.current) {
      return;
    }

    lock.current = true;
    wait(true);
    set('');
    try {
      await task();
      await client.invalidateQueries();
    } catch (e) {
      set(e instanceof Error ? e.message : 'Повторите попытку');
    } finally {
      lock.current = false;
      wait(false);
    }
  }

  return {
    run,
    busy,
    reset: () => set(''),
    message: error ? (
      <div role="alert" className="error">
        {error}
      </div>
    ) : null,
  };
}

export function Table({
  cols,
  rows,
  empty = 'Записей пока нет',
}: {
  cols: string[];
  rows: ReactNode[][];
  empty?: string;
}) {
  return rows.length ? (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            {cols.map((c) => (
              <th key={c}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((v, j) => (
                <td key={j}>{v}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ) : (
    <p className="empty">{empty}</p>
  );
}
