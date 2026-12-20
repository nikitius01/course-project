import { GroupFilters } from './GroupFilters';
import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Plus, Pencil } from 'lucide-react';
import {
  api,
  all,
  fields,
  Row,
  Select,
  Modal,
  Table,
  useAction,
  useLook,
  roles,
  rooms,
  opts,
  Status,
  query,
  label,
} from './ui';

const catalog: Record<string, string[]> = {
  groups: ['Группы', 'name', 'facultyId', 'course', 'specialty', 'parentGroupId'],
  people: ['Персоны', 'fullName', 'email', 'phone'],
  students: ['Студенты', 'personId', 'studentNumber', 'groupId'],
  teachers: ['Преподаватели', 'personId', 'department', 'position'],
  administrators: ['Администраторы', 'personId', 'adminLevel'],
  disciplines: ['Дисциплины', 'name', 'shortName', 'hours'],
  buildings: ['Корпуса', 'name', 'address'],
  rooms: ['Аудитории', 'buildingId', 'number', 'capacity', 'roomType'],
  terms: ['Семестры', 'academicYear', 'semester', 'startsOn', 'endsOn'],
  'time-slots': ['Сетка пар', 'slotId', 'lessonNo', 'startTime', 'endTime'],
  accounts: ['Пользователи', 'personId', 'login', 'role', 'isActive'],
};

const titles: Row = {
  name: 'Название',
  facultyId: 'Факультет',
  course: 'Курс',
  specialty: 'Специальность',
  parentGroupId: 'Родительская группа',
  fullName: 'ФИО',
  email: 'Почта',
  phone: 'Телефон',
  personId: 'Персона',
  studentNumber: 'Студенческий билет',
  groupId: 'Группа',
  department: 'Кафедра',
  position: 'Должность',
  adminLevel: 'Уровень',
  shortName: 'Сокращение',
  hours: 'Часы',
  address: 'Адрес',
  buildingId: 'Корпус',
  number: 'Номер',
  capacity: 'Мест',
  roomType: 'Тип',
  academicYear: 'Учебный год',
  semester: 'Семестр',
  startsOn: 'Начало',
  endsOn: 'Окончание',
  slotId: 'Код пары',
  lessonNo: 'Номер пары',
  startTime: 'Начало',
  endTime: 'Окончание',
  login: 'Логин',
  role: 'Роль',
  isActive: 'Активность',
  temporaryPassword: 'Временный пароль',
  students: 'Студентов',
};

const numeric = ['course', 'hours', 'adminLevel', 'capacity', 'semester', 'slotId', 'lessonNo'];

export default function Admin() {
  const nav = useNavigate(),
    l = useLook(),
    a = useAction();
  const last = useLocation().pathname.split('/').pop()!,
    k = Object.hasOwn(catalog, last) ? last : 'groups';
  const [title, ...keys] = catalog[k],
    base = k === 'accounts' ? 'accounts' : 'catalog/' + k;
  const [search, find] = useState(''),
    [edit, set] = useState<Row | null>(null),
    [cursor, page] = useState(''),
    [reset, password] = useState(false);
  const [selection, selectGroups] = useState({ facultyId: '', course: '' });
  const filter = k === 'groups' ? selection : {};
  const list = useQuery({
    queryKey: ['admin', base, search, cursor, filter],
    queryFn: () => api(base + '?' + query({ q: search, cursor, ...filter })),
  });
  const people = useQuery({
    queryKey: ['admin', 'people'],
    queryFn: () => all('catalog/people'),
    enabled: !!edit && keys.includes('personId'),
  });
  const choices: Record<string, Row[]> = {
    personId: people.data || [],
    facultyId: l.faculties,
    parentGroupId: l.groups.filter(
      (g) => g.facultyId === (edit?.facultyId || '3') && g.id !== edit?.id,
    ),
    groupId: l.groups,
    buildingId: l.buildings,
    role: opts(roles),
    roomType: opts(rooms),
    isActive: opts({ true: 'Активен', false: 'Заблокирован' }),
  };
  const cols = k === 'groups' ? [...keys, 'students'] : keys;
  const open = (id: string) =>
    a.run(async () => {
      password(false);
      set(await api(base + '/' + id));
    });
  const close = () => {
    set(null);
    a.reset();
    password(false);
  };
  const properties = reset
    ? ['temporaryPassword']
    : edit?.id
      ? keys.filter((x) => !['personId', 'slotId'].includes(x))
      : k === 'accounts'
        ? [...keys, 'temporaryPassword']
        : keys;

  return (
    <>
      <div className="heading">
        <h1>{k === 'accounts' ? title : 'Справочники'}</h1>
        <button
          className="primary"
          onClick={() => {
            a.reset();
            set(
              k === 'groups'
                ? { facultyId: selection.facultyId || '3', course: selection.course }
                : {},
            );
          }}
        >
          <Plus />
          Добавить
        </button>
      </div>
      <section className="panel stack">
        <div className="row">
          {k !== 'accounts' && (
            <Select
              title="Справочник"
              value={k}
              items={Object.entries(catalog)
                .filter(([id]) => id !== 'accounts')
                .map(([id, [label]]) => ({ id, label }))}
              onChange={(e) => nav('/admin/catalog/' + e.target.value)}
            />
          )}
          {k === 'groups' && (
            <GroupFilters
              value={selection}
              change={(next) => {
                selectGroups(next);
                page('');
              }}
            />
          )}
          <label>
            Поиск
            <input
              value={search}
              placeholder="Найти запись…"
              onChange={(e) => {
                find(e.target.value);
                page('');
              }}
            />
          </label>
        </div>
        <Status q={list} />
        {!edit && a.message}
        <Table
          cols={[...cols.map((x) => titles[x]), '']}
          rows={(list.data?.items || []).map((r: Row) => [
            ...cols.map((x) =>
              x === 'personId' ? r.fullName : choices[x] ? label(choices[x], r[x]) : (r[x] ?? '—'),
            ),
            <button onClick={() => open(r.id)}>
              <Pencil />
              Открыть
            </button>,
          ])}
        />
        <div className="row">
          {cursor && <button onClick={() => page('')}>В начало</button>}
          {list.data?.nextCursor && (
            <button onClick={() => page(list.data!.nextCursor)}>Далее</button>
          )}
        </div>
      </section>
      {edit && (
        <Modal title={title + ' · ' + (edit.id ? '№ ' + edit.id : 'Новая запись')} close={close}>
          <Status q={people} />
          <form
            className="stack"
            key={String(reset)}
            onSubmit={(e) => {
              e.preventDefault();
              const f = fields(e.currentTarget),
                body: Row = {};
              for (const [x, v] of Object.entries(f)) {
                body[x] = numeric.includes(x) ? +v : x === 'isActive' ? v === 'true' : v || null;
              }

              a.run(async () => {
                await api(
                  base + (edit.id ? '/' + edit.id : '') + (reset ? '/reset-password' : ''),
                  edit.id && !reset ? 'PATCH' : 'POST',
                  body,
                  edit.etag,
                );
                close();
              });
            }}
          >
            {edit.fullName && <strong>{edit.fullName}</strong>}
            {properties.map((x) =>
              choices[x] ? (
                <Select
                  key={x === 'parentGroupId' ? x + edit.facultyId : x}
                  onChange={
                    x === 'facultyId'
                      ? (e) => set({ ...edit, facultyId: e.target.value, parentGroupId: null })
                      : undefined
                  }
                  name={x}
                  title={titles[x]}
                  items={choices[x]}
                  required={x !== 'parentGroupId'}
                  blank={x === 'parentGroupId' ? 'Без родителя' : undefined}
                  defaultValue={String(edit[x] ?? (x === 'isActive' ? 'true' : ''))}
                />
              ) : (
                <label key={x}>
                  {titles[x]}
                  <input
                    name={x}
                    required={!['phone', 'email'].includes(x)}
                    type={
                      numeric.includes(x)
                        ? 'number'
                        : x.endsWith('On')
                          ? 'date'
                          : x.endsWith('Time')
                            ? 'time'
                            : x === 'temporaryPassword'
                              ? 'password'
                              : x === 'email'
                                ? 'email'
                                : 'text'
                    }
                    min={numeric.includes(x) ? 1 : undefined}
                    minLength={x === 'temporaryPassword' ? 12 : undefined}
                    defaultValue={edit[x] ?? ''}
                    placeholder={
                      x === 'academicYear'
                        ? '2026/2027'
                        : x === 'temporaryPassword'
                          ? 'От 12 символов'
                          : ''
                    }
                  />
                </label>
              ),
            )}
            {a.message}
            <div className="row">
              <button disabled={a.busy} className="primary">
                Сохранить
              </button>
              {edit.id && k === 'accounts' && (
                <button type="button" onClick={() => password(!reset)}>
                  {reset ? 'Назад' : 'Сбросить пароль'}
                </button>
              )}
              {edit.id && k !== 'accounts' && (
                <button
                  className="danger"
                  type="button"
                  onClick={() => {
                    if (confirm('Удалить запись № ' + edit.id + '?')) {
                      a.run(async () => {
                        await api(base + '/' + edit.id, 'DELETE', undefined, edit.etag);
                        close();
                      });
                    }
                  }}
                >
                  Удалить
                </button>
              )}
            </div>
          </form>
          {edit.disciplineIds && (
            <>
              <h3>Допуски к дисциплинам</h3>
              {l.disciplines.map((d) => (
                <label key={d.id} className="check">
                  <input
                    type="checkbox"
                    checked={edit.disciplineIds.includes(d.id)}
                    disabled={a.busy}
                    onChange={(e) => {
                      const method = e.target.checked ? 'PUT' : 'DELETE';
                      a.run(async () => {
                        await api(
                          base + '/' + edit.id + '/disciplines/' + d.id,
                          method,
                          undefined,
                          edit.etag,
                        );
                        set(await api(base + '/' + edit.id));
                      });
                    }}
                  />
                  {d.label}
                </label>
              ))}
            </>
          )}
        </Modal>
      )}
    </>
  );
}
