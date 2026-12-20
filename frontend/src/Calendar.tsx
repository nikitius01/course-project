import { GroupFilters, groupsFor } from './GroupFilters';
import { useState, useRef } from 'react';
import { useSearchParams, useNavigate, useLocation } from 'react-router-dom';
import {
  Download,
  ChevronLeft,
  ChevronRight,
  SlidersHorizontal,
  MapPin,
  CalendarDays,
} from 'lucide-react';
import {
  type Row,
  api,
  query,
  useData,
  useUser,
  useLook,
  fmt,
  today,
  demo,
  add,
  monday,
  days,
  lessons,
  Select,
  Modal,
  useAction,
  Status,
  fields,
  Table,
} from './ui';

function Dates({ r }: { r: Row }) {
  return (
    <div className="inset">
      <b>{r.sourceTitle || r.discipline + ' · ' + lessons[r.lessonType]}</b>
      <p>
        {fmt(r.date)} · {r.startTime}
        {r.endTime && '–' + r.endTime} · {r.group}
      </p>
      {r.teacher}
      <br />
      {r.building} · {r.room}
    </div>
  );
}

function Detail({ id, close }: { id: string; close: () => void }) {
  const q = useData('calendar/lessons/' + id),
    l = useLook(),
    a = useAction(),
    u = useUser();
  // Даже после фонового обновления отправляем версию, с которой открыли форму.
  const snapshot = useRef<Row | undefined>(undefined);
  if (q.data && !q.isFetching && !snapshot.current) {
    snapshot.current = q.data;
  }

  const r = snapshot.current,
    p = r?.current || r?.original,
    path = 'calendar/lessons/' + id + '/change';
  const edit = (body?: Row) =>
    a.run(async () => {
      await api(path, body ? 'PUT' : 'DELETE', body, r!.etag);
      close();
    });

  return (
    <Modal title="Карточка занятия" close={close}>
      <Status q={q} />
      {r && (
        <>
          {(r.moved || r.replaced || r.cancelled) && (
            <>
              <h3>{r.cancelled ? 'Отменено' : 'Было'}</h3>
              <Dates r={{ ...r.original, lessonType: r.lessonType }} />
            </>
          )}
          {r.current && (
            <>
              <h3>{r.moved || r.replaced ? 'Стало' : 'Занятие'}</h3>
              <Dates r={{ ...p, lessonType: r.lessonType }} />
            </>
          )}
          {u.role === 'DISPATCHER' && (
            <>
              <h3>Изменить занятие</h3>
              <form
                className="grid"
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = fields(e.currentTarget);
                  edit({ ...f, slotId: +f.slotId });
                }}
              >
                <label>
                  Дата
                  <input required type="date" name="date" defaultValue={p.date} />
                </label>
                <Select
                  title="Пара"
                  name="slotId"
                  items={l['time-slots']}
                  defaultValue={p.slotId}
                />
                <Select
                  title="Преподаватель"
                  name="teacherId"
                  items={l.teachers}
                  defaultValue={p.teacherId}
                />
                <Select title="Аудитория" name="roomId" items={l.rooms} defaultValue={p.roomId} />
                <Select
                  title="Дисциплина"
                  name="disciplineId"
                  items={l.disciplines}
                  defaultValue={p.disciplineId}
                />
                <label>
                  Причина
                  <input name="reason" />
                </label>
                <button className="primary" disabled={a.busy}>
                  Сохранить
                </button>
                {!r.cancelled && (
                  <button
                    type="button"
                    className="danger"
                    onClick={() => {
                      const reason = prompt('Отменить занятие? Укажите причину при необходимости.');
                      if (reason !== null) {
                        edit({ cancelled: true, reason });
                      }
                    }}
                  >
                    Отменить пару
                  </button>
                )}
                {(r.moved || r.replaced || r.cancelled) && (
                  <button
                    type="button"
                    onClick={() => {
                      if (confirm('Вернуть исходное занятие?')) {
                        edit();
                      }
                    }}
                  >
                    Восстановить
                  </button>
                )}
              </form>
              {a.message}
            </>
          )}
        </>
      )}
    </Modal>
  );
}

export default function Calendar() {
  const u = useUser(),
    l = useLook(),
    [params, set] = useSearchParams(),
    nav = useNavigate(),
    loc = useLocation();
  const [filters, show] = useState(false);
  const f = Object.fromEntries(params),
    now = today(),
    mine = ['STUDENT', 'TEACHER'].includes(u.role);
  const term =
    l.terms.find((t) => t.id === f.term) ||
    l.terms.find((t) => t.startsOn <= now && t.endsOn >= now) ||
    l.terms[0];
  if (!term) {
    return <p>Семестр ещё не создан</p>;
  }

  return <Grid {...{ u, l, params, set, nav, loc, filters, show, f, now, mine, term }} />;
}

function CalendarExport({ params, data, refresh, pending }: Row) {
  const [snapshot, setSnapshot] = useState<Row | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const period = new URLSearchParams(params);
  const from = period.get('from')!,
    to = period.get('to')!;

  async function download(format: 'pdf' | 'xlsx') {
    setBusy(true);
    setError('');
    try {
      const url =
        '/api/v1/calendar/export?' + params + '&' + query({ revision: snapshot!.revision, format });
      const response = await fetch(url);
      if (response.status === 401) {
        window.dispatchEvent(new Event('expired'));
      }
      if (response.status === 409) {
        setStale(true);
        return;
      }
      if (!response.ok) {
        throw Error();
      }

      const a = document.createElement('a');
      a.href = URL.createObjectURL(await response.blob());
      a.download = `schedule-${from}-${to}.${format}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    } catch {
      setError('Не удалось скачать файл. Проверьте подключение и повторите попытку.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        disabled={pending || busy || !data?.revision || data.publicationState === 'UNPUBLISHED'}
        onClick={() => {
          setSnapshot(data);
          setError('');
          setStale(false);
        }}
      >
        <Download /> Экспорт
      </button>
      {snapshot && (
        <Modal title="Экспорт расписания" close={() => setSnapshot(null)}>
          <div className="inset">
            <b>
              {fmt(from)} — {fmt(to)}
            </b>
            <p style={{ overflowWrap: 'anywhere' }}>{snapshot.description}</p>
            Действующих пар · {snapshot.activeCount} · Изменений · {snapshot.changes.length}
            {snapshot.publicationState === 'PARTIAL' && (
              <p>В файл войдут только опубликованные занятия.</p>
            )}
          </div>
          {stale ? (
            <div role="alert">
              <p>Расписание изменилось. Обновите календарь и проверьте выборку.</p>
              <button
                onClick={() => {
                  setSnapshot(null);
                  refresh();
                }}
              >
                Обновить календарь
              </button>
            </div>
          ) : (
            <>
              <p>
                Для печати откройте скачанный PDF. В Excel занятия и изменения будут на отдельных
                листах.
              </p>
              <div className="row">
                <button className="primary" disabled={busy} onClick={() => download('pdf')}>
                  Скачать PDF
                </button>
                <button disabled={busy} onClick={() => download('xlsx')}>
                  Скачать Excel
                </button>
              </div>
              {busy && <p role="status">Готовим файл…</p>}
              {error && <p role="alert">{error}</p>}
            </>
          )}
        </Modal>
      )}
    </>
  );
}

function Grid({ u, l, params, set, nav, loc, filters, show, f, now, mine, term }: Row) {
  const start = term.startsOn,
    end = term.endsOn,
    clamp = (s: string) => (s < start ? start : s > end ? end : s);
  // В демонстрационной базе полное расписание занятий есть за одну неделю.
  const demoDate = '2026-12-14';
  const initialDate = demo && start <= demoDate && demoDate <= end ? demoDate : now;
  const date = clamp(
    /^\d{4}-\d\d-\d\d$/.test(f.date) && Number.isFinite(Date.parse(f.date))
      ? f.date
      : initialDate < start || initialDate > end
        ? start
        : initialDate,
  );
  const week = monday(date),
    view = f.view || 'week',
    n = 1 + Math.floor((Date.parse(date) - Date.parse(start)) / 604800000);
  const scope = f.scope || (mine ? 'mine' : 'group');
  const change = (x: Row) => {
    const copy = new URLSearchParams(params);
    for (const [k, v] of Object.entries(x)) {
      v ? copy.set(k, v) : copy.delete(k);
    }

    set(copy, { replace: true });
  };
  const ownGroup =
    scope === 'mine' && u.role === 'STUDENT'
      ? l.groups.find((g: Row) => g.id === u.groupId)
      : undefined;
  const filtersForGroups = ownGroup
    ? { facultyId: ownGroup.facultyId, course: String(ownGroup.course) }
    : f;
  const groups = groupsFor(l.groups, filtersForGroups);
  const groupId =
      groups.find((g) => g.id === f.groupId)?.id || (scope === 'group' ? groups[0]?.id : ''),
    teacherId = f.teacherId || (scope === 'teacher' ? l.teachers[0]?.id : ''),
    roomId = f.roomId || (scope === 'room' ? l.rooms[0]?.id : '');
  const from = view === 'term' ? start : view === 'week' ? week : date,
    to = view === 'term' ? end : view === 'week' ? clamp(add(week, 6)) : date;
  const selection = query({
    scope,
    from,
    to,
    groupId,
    facultyId: ownGroup ? undefined : f.facultyId,
    course: ownGroup ? undefined : f.course,
    teacherId,
    roomId,
    buildingId: f.buildingId,
    q: f.q,
  });
  const q = useData(scope === 'group' && !groupId ? '' : 'calendar?' + selection),
    data = q.data;
  const dates = Array.from(
    { length: Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1 },
    (_, i) => add(from, i),
  );
  const open = (id: string) =>
    nav('/calendar/lessons/' + id + loc.search, { state: { opened: true } });
  const id = loc.pathname.split('/')[3];
  const close = () => (loc.state?.opened ? nav(-1) : nav('/calendar' + loc.search));
  const rows: Row[] = [
    ...(data?.lessons || []),
    ...(data?.changes || [])
      .filter((x: Row) => x.matchesOriginal && (x.cancelled || x.moved || !x.matchesCurrent))
      .map((x: Row) => ({
        ...x.original,
        id: x.id,
        note: x.cancelled
          ? 'Отменено'
          : x.moved
            ? 'Перенесено на ' + fmt(x.current.date) + ' · ' + x.current.startTime
            : 'Замена преподавателя или аудитории',
      })),
  ];
  const card = (r: Row, i: number) => {
    const old = data?.changes.find((x: Row) => x.id === r.id);
    return (
      <button
        key={i}
        className={'lesson ' + (r.note ? 'notice' : 'c' + (+r.disciplineId % 5))}
        onClick={() => open(r.id)}
      >
        <small>
          {r.note || lessons[r.lessonType]} · {r.group}
        </small>
        <strong>{r.sourceTitle || r.discipline}</strong>
        {r.sourceTitle && (
          <small>
            {r.startTime}
            {r.endTime && '–' + r.endTime}
            {r.sources?.includes('UMUSession') && ' · Сессия'}
          </small>
        )}
        <span>{r.teacher}</span>
        <span>
          <MapPin size={13} />
          {r.room} · {r.building}
        </span>
        {!r.note && r.changed && (
          <b>
            {old?.moved ? 'С ' + fmt(old.original.date) + ' ' + old.original.startTime : 'Замена'}
          </b>
        )}
      </button>
    );
  };
  const emptyFilter =
    !rows.length &&
    !!(
      f.q ||
      f.buildingId ||
      (scope !== 'teacher' && f.teacherId) ||
      (scope !== 'room' && f.roomId) ||
      (scope !== 'group' && (f.groupId || f.course || f.facultyId))
    );
  const day = (d: string) => (
    <div className="agenda">
      {(l['time-slots'] as Row[]).map((t) => {
        const list = rows.filter((r) => r.date === d && r.slotId == t.id);
        return list.length ? (
          <div key={t.id}>
            <b>
              {list[0].startTime || t.startTime}
              <small>{list[0].endTime ?? t.endTime}</small>
              <small>{t.label} пара</small>
            </b>
            <div>{list.map(card)}</div>
          </div>
        ) : null;
      })}
      {!emptyFilter && (view === 'day' || rows.length > 0) && !rows.some((r) => r.date === d) && (
        <p className="empty">На этот день занятий нет</p>
      )}
    </div>
  );
  const modes = [
    ['day', 'День'],
    ['week', 'Неделя'],
    ['term', 'Семестр'],
  ];
  const scopeOptions = [
    ...(mine
      ? [{ id: 'mine', label: u.role === 'STUDENT' ? 'Моё расписание' : 'Мои занятия' }]
      : []),
    { id: 'group', label: 'Группа' },
    { id: 'teacher', label: 'Преподаватель' },
    { id: 'room', label: 'Аудитория' },
  ];
  const filter = (title: string, key: string, items: Row[], value: string, required: boolean) => (
    <Select
      title={title}
      items={items}
      blank={required ? undefined : 'Все'}
      value={value || ''}
      onChange={(e) => change({ [key]: e.target.value })}
    />
  );

  return (
    <>
      <div className="heading">
        <div>
          <h1>
            {scopeOptions.find((x) => x.id === scope)?.label === 'Мои занятия'
              ? 'Мои занятия'
              : scope === 'mine'
                ? 'Моё расписание'
                : 'Расписание'}
          </h1>
          <p>
            {term.label} семестр · {n} неделя, {n % 2 ? 'нечётная' : 'чётная'}
          </p>
        </div>
        <div className="segments">
          {modes.map(([k, v]) => (
            <button
              key={k}
              className={view === k ? 'active' : ''}
              onClick={() => change({ view: k })}
            >
              {v}
            </button>
          ))}
        </div>
      </div>
      <section className="panel calendar">
        <div className="bar">
          <div className="row">
            {view !== 'term' && (
              <>
                <button
                  className="icon"
                  aria-label="Назад"
                  disabled={from === start}
                  onClick={() => change({ date: clamp(add(date, view === 'day' ? -1 : -7)) })}
                >
                  <ChevronLeft />
                </button>
                <b>
                  {fmt(from)}
                  {view === 'week' ? ' — ' + fmt(dates[5] || to) : ''}
                </b>
                <button
                  className="icon"
                  aria-label="Вперёд"
                  disabled={to === end}
                  onClick={() => change({ date: clamp(add(date, view === 'day' ? 1 : 7)) })}
                >
                  <ChevronRight />
                </button>
                <button
                  onClick={() => {
                    const t = l.terms.find((x: Row) => x.startsOn <= now && x.endsOn >= now);
                    if (t) {
                      change({ date: now, term: t.id });
                    } else {
                      show(true);
                    }
                  }}
                >
                  Сегодня
                </button>
              </>
            )}
          </div>
          <div className="row">
            <CalendarExport
              key={selection}
              params={selection}
              data={data}
              refresh={q.refetch}
              pending={q.isFetching || q.isError}
            />
            <button onClick={() => show(!filters)}>
              <SlidersHorizontal />
              Фильтры
            </button>
          </div>
        </div>
        {(now < start || now > end) && (
          <p>
            Сегодня вне выбранного семестра. Доступны даты с {fmt(start)} по {fmt(end)}.
          </p>
        )}
        <div className={'filters ' + (filters ? 'visible' : '')}>
          <Select
            title="Смотреть"
            items={scopeOptions}
            value={scope}
            onChange={(e) =>
              change({
                scope: e.target.value,
                facultyId: '',
                course: '',
                groupId: '',
                teacherId: '',
                roomId: '',
                buildingId: '',
              })
            }
          />
          <GroupFilters
            value={filtersForGroups}
            fixed={!!ownGroup}
            change={(next) => change({ ...next, groupId: '' })}
          />
          {scope !== 'mine' && filter('Группа', 'groupId', groups, groupId, scope === 'group')}
          {scope !== 'mine' &&
            filter('Преподаватель', 'teacherId', l.teachers, teacherId, scope === 'teacher')}
          {filter('Аудитория', 'roomId', l.rooms, roomId, scope === 'room')}
          {filters && (
            <>
              {filter('Корпус', 'buildingId', l.buildings, f.buildingId, false)}
              <Select
                title="Семестр"
                items={l.terms}
                value={term.id}
                onChange={(e) =>
                  change({
                    term: e.target.value,
                    date: l.terms.find((t: Row) => t.id === e.target.value).startsOn,
                  })
                }
              />
              <label>
                Дата
                <input
                  type="date"
                  min={start}
                  max={end}
                  value={date}
                  onChange={(e) => change({ date: e.target.value })}
                />
              </label>
            </>
          )}
          <label>
            Поиск
            <input
              placeholder="Дисциплина, преподаватель…"
              maxLength={100}
              value={f.q || ''}
              onChange={(e) => change({ q: e.target.value })}
            />
          </label>
          <button className="plain" onClick={() => set({ view, term: term.id, date })}>
            Сбросить фильтры
          </button>
        </div>
        <Status q={q} />
        {scope === 'group' && !groupId && <p className="empty">Групп по этим фильтрам нет</p>}
        {data && (
          <>
            {data.publicationState === 'PARTIAL' && (
              <p>Для части групп расписание ещё не опубликовано</p>
            )}
            {data.publicationState === 'UNPUBLISHED' ? (
              <p className="empty">Расписание ещё не опубликовано</p>
            ) : (
              <>
                {emptyFilter ? (
                  <p className="empty">По выбранным условиям занятий нет</p>
                ) : !rows.length && view !== 'day' ? (
                  <p className="empty">За этот период занятий нет</p>
                ) : null}
                {view === 'week' && (
                  <>
                    <div className="week">
                      <div className="dayhead">
                        <CalendarDays />
                      </div>
                      {days.slice(0, 6).map((v, i) => (
                        <button
                          className={'dayhead ' + (dates[i] === now ? 'today' : '')}
                          key={i}
                          disabled={!dates[i]}
                          onClick={() => change({ date: dates[i], view: 'day' })}
                        >
                          {v} {dates[i]?.slice(-2)}
                        </button>
                      ))}
                      {(l['time-slots'] as Row[]).flatMap((t) => [
                        <div className="time" key={t.id}>
                          {t.label} пара<small>{t.startTime}</small>
                          <small>{t.endTime}</small>
                        </div>,
                        ...days
                          .slice(0, 6)
                          .map((_, i) => (
                            <div key={t.id + '-' + i}>
                              {rows
                                .filter((r) => r.date === dates[i] && r.slotId == t.id)
                                .map(card)}
                            </div>
                          )),
                      ])}
                    </div>
                    <div className="mobileWeek">
                      <div className="segments">
                        {dates.map((d, i) => (
                          <button
                            key={d}
                            className={date === d ? 'active' : ''}
                            onClick={() => change({ date: d })}
                          >
                            {days[i]}
                            <br />
                            {d.slice(-2)}
                          </button>
                        ))}
                      </div>
                      {day(date)}
                    </div>
                  </>
                )}
                {view === 'day' && day(date)}
                {view === 'term' && (
                  <div className="months">
                    {[...new Set(dates.map((d) => d.slice(0, 7)))].map((m) => (
                      <div key={m}>
                        <h3>{fmt(m + '-01', { month: 'long', year: 'numeric' })}</h3>
                        <div className="month">
                          {days.map((d) => (
                            <small key={d}>{d}</small>
                          ))}
                          {dates
                            .filter((d) => d.startsWith(m))
                            .map((d) => (
                              <button
                                key={d}
                                style={{ gridColumn: new Date(d).getUTCDay() || 7 }}
                                onClick={() => change({ date: d, view: 'day' })}
                              >
                                {+d.slice(-2)}
                                <small>
                                  {data.lessons.filter((r: Row) => r.date === d).length || '·'}
                                </small>
                              </button>
                            ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </>
        )}
      </section>
      {id && <Detail key={id} id={id} close={close} />}
    </>
  );
}

export function Teacher() {
  const blocks = useLocation().pathname.endsWith('blocks'),
    l = useLook(),
    a = useAction();
  const [term, set] = useState(''),
    [from, start] = useState(''),
    [to, end] = useState('');
  const t = l.terms.find((x) => x.id === term) || l.terms[0],
    path = blocks ? 'me/blocks' : 'me/workload';
  const q = useData(t ? path + '?' + query({ from: from || t.startsOn, to: to || t.endsOn }) : '');
  if (!t) {
    return <p>Нет семестра</p>;
  }

  return (
    <>
      <h1>{blocks ? 'Недоступность' : 'Моя нагрузка'}</h1>
      <section className="panel stack">
        <div className="row">
          <Select
            title="Семестр"
            items={l.terms}
            value={t.id}
            onChange={(e) => {
              set(e.target.value);
              start('');
              end('');
            }}
          />
          <label>
            С
            <input type="date" value={from || t.startsOn} onChange={(e) => start(e.target.value)} />
          </label>
          <label>
            По
            <input type="date" value={to || t.endsOn} onChange={(e) => end(e.target.value)} />
          </label>
        </div>
        {blocks && (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              const f = fields(e.currentTarget);
              a.run(async () => {
                await api(path, 'POST', { ...f, slotId: +f.slotId });
                start('');
                end('');
              });
            }}
          >
            <label>
              Дата
              <input required name="date" type="date" min={t.startsOn} max={t.endsOn} />
            </label>
            <Select title="Пара" name="slotId" items={l['time-slots']} />
            <label>
              Причина
              <input maxLength={500} name="reason" placeholder="Необязательно" />
            </label>
            <button className="primary" disabled={a.busy}>
              Добавить
            </button>
          </form>
        )}
        <Status q={q} />
        {a.message}
        {q.data &&
          (blocks ? (
            <Table
              cols={['Дата', 'Пара', 'Причина', '']}
              rows={q.data.items.map((r: Row) => [
                fmt(r.date),
                l['time-slots'].find((t) => t.id === String(r.slotId))?.label,
                r.reason,
                <button
                  onClick={() => a.run(() => api(path + '/' + r.id, 'DELETE', undefined, r.etag))}
                >
                  Снять
                </button>,
              ])}
            />
          ) : (
            <>
              <h2>Всего пар · {q.data.total}</h2>
              <Table
                cols={['Дисциплина', 'Вид', 'Группа', 'Пар']}
                rows={q.data.items.map((r: Row) => [
                  r.discipline,
                  lessons[r.lessonType],
                  r.group,
                  r.count,
                ])}
              />
            </>
          ))}
      </section>
    </>
  );
}
