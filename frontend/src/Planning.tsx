import { GroupFilters, groupsFor } from './GroupFilters';
import { useState, useRef } from 'react';
import { useLocation, useNavigate, Link, useSearchParams } from 'react-router-dom';
import { Plus, Copy, WandSparkles, Pin, Send } from 'lucide-react';
import {
  api,
  fields,
  useLook,
  useData,
  Row,
  Select,
  Modal,
  Table,
  useAction,
  Status,
  states,
  query,
  fmt,
  stamp,
  lessons,
  rooms,
  label,
  opts,
  days,
  explain,
  today,
} from './ui';

const url = (id: string) => '/planning/drafts/' + id;

const entryName = (p: Row) =>
  p.kind === 'once'
    ? fmt(p.date)
    : days[p.dayOfWeek - 1] +
      ' · ' +
      ({ ALL: 'каждую неделю', ODD: 'нечётные', EVEN: 'чётные' } as Row)[p.weekType];

const versionOptions = (rows: Row[]) =>
  rows.map((r) => ({ id: r.id, label: '№ ' + r.id + ' · ' + states[r.status] }));

export default function Planning() {
  const l = useLook(),
    nav = useNavigate(),
    [, , mode, id] = useLocation().pathname.split('/'),
    [params, set] = useSearchParams();
  const selection = {
    facultyId: params.get('facultyId') || '',
    course: params.get('course') || '',
  };
  const visibleGroups = groupsFor(l.groups, selection);
  const termId = params.get('term') || l.terms[0]?.id,
    groupId = visibleGroups.find((g) => g.id === params.get('group'))?.id || visibleGroups[0]?.id;
  const all = useData('schedules?' + query({ termId })),
    loads = useData('loads?' + query({ termId }));
  const rows: Row[] = all.data?.items || [],
    plans: Row[] = loads.data?.items || [],
    versions = rows.filter((r) => r.groupId === groupId);
  const [compare, diff] = useState<Row | null>(null),
    a = useAction();
  const create = (sourceId?: string) =>
    a.run(async () => {
      const r = await api('schedules', 'POST', { termId, groupId, sourceId });
      nav(url(r.id));
    });
  if (mode === 'drafts') {
    return <Editor id={id} />;
  }
  if (mode === 'changes') {
    return <Audit />;
  }
  if (mode === 'generation' && id) {
    return <Job id={id} />;
  }

  const archive = mode === 'archive',
    gen = mode === 'generation',
    pub = mode === 'publish',
    load = mode === 'loads';
  const title = archive
    ? 'Архив'
    : gen
      ? 'Генерация'
      : pub
        ? 'Публикация'
        : load
          ? 'Учебная нагрузка'
          : 'Планирование';
  const shown = versions.filter((v) =>
    archive ? v.status === 'ARCHIVED' : v.status !== 'ARCHIVED',
  );
  const spot = (r: Row) =>
    fmt(r.date) +
    ' · ' +
    r.slotId +
    ' пара · ' +
    label(l.disciplines, r.disciplineId) +
    ' · ' +
    label(l.teachers, r.teacherId) +
    ' · ' +
    label(l.rooms, r.roomId);

  return (
    <>
      <div className="heading">
        <h1>{title}</h1>
        {!mode && (
          <div className="row">
            <Link className="btn" to={'/planning/generation?term=' + termId}>
              <WandSparkles />
              Генерация
            </Link>
            <button
              className="primary"
              disabled={!groupId || !termId || a.busy}
              onClick={() => create()}
            >
              <Plus />
              Новый черновик
            </button>
          </div>
        )}
      </div>
      <section className="panel stack">
        <div className="row">
          <Select
            title="Семестр"
            items={l.terms}
            value={termId}
            onChange={(e) => set({ ...selection, term: e.target.value, group: groupId })}
          />
          <GroupFilters value={selection} change={(next) => set({ term: termId, ...next })} />
          {!gen && !pub && (
            <Select
              title="Группа"
              items={visibleGroups}
              value={groupId}
              onChange={(e) => set({ ...selection, term: termId, group: e.target.value })}
            />
          )}
        </div>
        <Status q={all} />
        <Status q={loads} />
        {a.message}
        {!termId || !groupId ? (
          <p>Заполните группы и семестры в справочниках</p>
        ) : gen || pub ? (
          <Batch
            key={termId}
            visibleGroups={visibleGroups}
            publish={pub}
            termId={termId}
            rows={rows}
            plans={plans}
          />
        ) : load ? (
          <Loads
            key={termId + ':' + groupId}
            {...{ termId, groupId, versions }}
            plans={plans.filter((r) => r.groupId === groupId)}
          />
        ) : (
          <>
            <Table
              cols={['Версия', 'Состояние', 'Автор', 'Опубликовано', 'Действия']}
              empty={archive ? 'Архив пуст' : 'Создайте черновик или запустите генерацию'}
              rows={shown.map((r) => [
                <Link to={url(r.id)}>№ {r.id}</Link>,
                <span className="chip">{states[r.status]}</span>,
                r.authorId ? '№ ' + r.authorId : 'Импорт',
                stamp(r.publishedAt),
                <div className="row">
                  <Link className="btn" to={url(r.id)}>
                    Открыть
                  </Link>
                  <button onClick={() => create(r.id)}>
                    <Copy />
                    Копия
                  </button>
                  {r.status === 'DRAFT' && (
                    <button
                      className="danger"
                      onClick={() => {
                        if (confirm('Удалить черновик № ' + r.id + '?')) {
                          a.run(() =>
                            api(
                              'schedules/' + r.id,
                              'DELETE',
                              undefined,
                              '"' + r.id + '-' + r.revision + '"',
                            ),
                          );
                        }
                      }}
                    >
                      Удалить
                    </button>
                  )}
                </div>,
              ])}
            />
            {versions.length > 1 && (
              <form
                key={groupId}
                className="row"
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = fields(e.currentTarget);
                  a.run(async () => {
                    if (f.before === f.after) {
                      throw Error('Выберите разные версии');
                    }

                    diff(await api('schedules/' + f.before + '/diff?otherId=' + f.after));
                  });
                }}
              >
                <Select
                  title="Было"
                  items={versionOptions(versions)}
                  name="before"
                  defaultValue={versions[1].id}
                />
                <Select title="Стало" items={versionOptions(versions)} name="after" />
                <button>Сравнить</button>
              </form>
            )}
            {compare && (
              <Modal
                title={'Сравнение № ' + compare.before.id + ' → № ' + compare.after.id}
                close={() => diff(null)}
              >
                <Table
                  cols={['Действие', 'Занятие']}
                  empty="Назначения совпадают"
                  rows={[
                    ...compare.changed.map((x: Row) => [
                      'Изменено',
                      spot(x.before) + ' → ' + spot(x.after),
                    ]),
                    ...compare.added.map((x: Row) => ['Добавлено', spot(x)]),
                    ...compare.removed.map((x: Row) => ['Убрано', spot(x)]),
                  ]}
                />
                {[compare.changesBefore, compare.changesAfter].map((xs: Row[], i) => (
                  <div key={i}>
                    <h3>{i ? 'Стало' : 'Было'} · разовые изменения</h3>
                    {xs.map((x) => (
                      <p key={x.changeId}>
                        {spot(x.original)} → {x.cancelled ? 'Отмена' : spot(x)}
                      </p>
                    ))}
                  </div>
                ))}
              </Modal>
            )}
          </>
        )}
      </section>
    </>
  );
}

function Loads({
  plans,
  versions,
  termId,
  groupId,
}: {
  plans: Row[];
  versions: Row[];
  termId: string;
  groupId: string;
}) {
  const l = useLook(),
    a = useAction(),
    [edit, set] = useState<Row | null>(null),
    [id, pick] = useState('');
  const version = id || versions[0]?.id,
    q = useData(version ? 'loads/summary?scheduleId=' + version : '');
  const open = (id: string) => a.run(async () => set(await api('loads/' + id)));

  return (
    <>
      <div className="bar">
        {version && (
          <Select
            title="Баланс версии"
            items={versionOptions(versions)}
            value={version}
            onChange={(e) => pick(e.target.value)}
          />
        )}
        <button
          className="primary"
          onClick={() => {
            a.reset();
            set({});
          }}
        >
          Добавить нагрузку
        </button>
      </div>
      <Status q={q} />
      {!edit && a.message}
      <Table
        cols={['Дисциплина', 'Вид', 'План', 'Назначено', 'Осталось', 'Избыток', '']}
        rows={plans.map((r) => {
          const x = q.data?.items.find((x: Row) => x.loadId === r.id),
            count = x?.assigned || 0;
          return [
            label(l.disciplines, r.disciplineId),
            lessons[r.lessonType],
            r.pairCount,
            count,
            Math.max(0, r.pairCount - count),
            Math.max(0, count - r.pairCount),
            <button onClick={() => open(r.id)}>Изменить</button>,
          ];
        })}
      />
      {edit && (
        <Modal title="Учебная нагрузка" close={() => set(null)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              const f = fields(e.currentTarget);
              a.run(async () => {
                await api(
                  'loads' + (edit.id ? '/' + edit.id : ''),
                  edit.id ? 'PATCH' : 'POST',
                  {
                    termId,
                    groupId,
                    ...f,
                    pairCount: +f.pairCount,
                    requiredRoomType: f.requiredRoomType || null,
                  },
                  edit.etag,
                );
                set(null);
              });
            }}
          >
            <Select
              name="disciplineId"
              title="Дисциплина"
              items={l.disciplines}
              defaultValue={edit.disciplineId}
              required
            />
            <Select
              name="lessonType"
              title="Вид"
              items={opts(lessons)}
              defaultValue={edit.lessonType}
            />
            <label>
              Число пар
              <input
                name="pairCount"
                type="number"
                min="1"
                defaultValue={edit.pairCount}
                required
              />
            </label>
            <Select
              name="requiredRoomType"
              title="Тип аудитории"
              items={opts(rooms)}
              blank="Любой"
              defaultValue={edit.requiredRoomType || ''}
            />
            {a.message}
            <button className="primary" disabled={a.busy}>
              Сохранить
            </button>
            {edit.id && (
              <button
                className="danger"
                type="button"
                onClick={() => {
                  if (confirm('Удалить нагрузку?')) {
                    a.run(async () => {
                      await api('loads/' + edit.id, 'DELETE', undefined, edit.etag);
                      set(null);
                    });
                  }
                }}
              >
                Удалить
              </button>
            )}
          </form>
        </Modal>
      )}
    </>
  );
}

function Editor({ id }: { id: string }) {
  const l = useLook(),
    q = useData('schedules/' + id),
    r = q.data,
    [edit, set] = useState<Row | null>(null);
  if (!r) {
    return <Status q={q} />;
  }

  const t = l.terms.find((x) => x.id === r.termId)!,
    draft = r.status === 'DRAFT',
    items: Row[] = r.summary.items;
  const name = (x: Row) =>
    x.disciplineId
      ? label(l.disciplines, x.disciplineId) + ' · ' + lessons[x.lessonType]
      : 'Строка не найдена';
  const totals = r.summary.totals;

  return (
    <>
      <Link to={'/planning?group=' + r.groupId + '&term=' + r.termId}>← К версиям</Link>
      <div className="heading">
        <h1>
          {states[r.status]} № {id} · {label(l.groups, r.groupId)}
        </h1>
        {draft && (
          <div className="row">
            <button onClick={() => set({ etag: r.etag })}>
              <Plus />
              Занятие
            </button>
            <Link
              className="btn primary"
              to={'/planning/publish?term=' + r.termId + '&draft=' + id}
            >
              <Send />К публикации
            </Link>
          </div>
        )}
      </div>
      <section className="panel stack">
        <details>
          <summary>
            План {totals.planned} · Назначено {totals.assigned} · Осталось {totals.missing} ·
            Избыток {totals.excess}
          </summary>
          <Table
            cols={['Нагрузка', 'План', 'Назначено', 'Осталось', 'Избыток']}
            rows={items.map((x) => [name(x), x.planned, x.assigned, x.missing, x.excess])}
          />
        </details>
        <Table
          cols={['Дата', 'Пара', 'Дисциплина', 'Преподаватель', 'Аудитория', '']}
          rows={r.entries.map((x: Row) => [
            entryName(x.pattern),
            label(l['time-slots'], x.slotId),
            <>
              {x.pinned && <Pin size={14} />} {name(items.find((i) => i.loadId === x.loadId) || {})}
              {x.conflicts?.map((e: Row, i: number) => (
                <small className="danger" key={i}>
                  {explain(e)}
                </small>
              ))}
            </>,
            label(l.teachers, x.teacherId),
            label(l.rooms, x.roomId),
            draft && <button onClick={() => set({ ...x, etag: r.etag })}>Изменить</button>,
          ])}
        />
        {!draft && <Link to={'/planning/changes?groupId=' + r.groupId}>Изменения группы</Link>}
      </section>
      {edit && <Entry {...{ r, t, items, edit, name }} close={() => set(null)} />}
    </>
  );
}

function Entry({ r, t, items, edit, name, close }: Row) {
  const l = useLook(),
    a = useAction(),
    [weekly, set] = useState(edit.pattern?.kind === 'weekly'),
    [free, show] = useState<Row[]>([]),
    form = useRef<HTMLFormElement>(null);
  const path = 'schedules/' + r.id + '/entries' + (edit.entryNo ? '/' + edit.entryNo : '');

  function values() {
    const f = fields(form.current!);
    return {
      loadId: f.loadId,
      teacherId: f.teacherId,
      roomId: f.roomId,
      slotId: +f.slotId,
      pinned: !!f.pinned,
      pattern: weekly
        ? { kind: 'weekly', dayOfWeek: +f.day, weekType: f.parity }
        : { kind: 'once', date: f.date },
    };
  }

  function search() {
    a.run(async () => {
      const { loadId, teacherId, slotId, pattern } = values(),
        { startsOn, endsOn } = t;
      const { dates } = await api('calendar/preview', 'POST', {
        term: { startsOn, endsOn },
        pattern,
      });
      const { buildingId, roomType } = fields(form.current!);
      const found = await api(
        'availability/rooms?' +
          query({
            scheduleId: r.id,
            groupId: r.groupId,
            entryNo: edit.entryNo,
            dates: dates.join(','),
            loadId,
            teacherId,
            slotId,
            buildingId,
            roomType,
          }),
      );
      show(found.items);
      if (!found.items.length) {
        throw Error('Нет подходящих помещений');
      }
    });
  }

  return (
    <Modal title={edit.entryNo ? 'Изменить занятие' : 'Новое занятие'} close={close}>
      {!items.length ? (
        <Link to={'/planning/loads?group=' + r.groupId + '&term=' + r.termId}>
          Сначала добавьте нагрузку
        </Link>
      ) : (
        <form
          className="stack"
          ref={form}
          onChange={() => show([])}
          onSubmit={(e) => {
            e.preventDefault();
            a.run(async () => {
              await api(path, edit.entryNo ? 'PATCH' : 'POST', values(), edit.etag);
              close();
            });
          }}
        >
          <Select
            title="Строка нагрузки"
            name="loadId"
            items={items.map((x: Row) => ({
              id: x.loadId,
              label: name(x) + ' · осталось ' + x.missing,
            }))}
            defaultValue={edit.loadId}
          />
          <label className="check">
            <input type="checkbox" checked={weekly} onChange={(e) => set(e.target.checked)} />
            Повторять по неделям
          </label>
          <div className="grid">
            {weekly ? (
              <>
                <Select
                  title="День"
                  name="day"
                  items={days.slice(0, 6).map((label, i) => ({ label, id: i + 1 }))}
                  defaultValue={edit.pattern?.dayOfWeek}
                />
                <Select
                  title="Неделя"
                  name="parity"
                  items={opts({ ALL: 'Каждая', ODD: 'Нечётная', EVEN: 'Чётная' })}
                  defaultValue={edit.pattern?.weekType}
                />
              </>
            ) : (
              <label>
                Дата
                <input
                  type="date"
                  name="date"
                  required
                  min={t.startsOn}
                  max={t.endsOn}
                  defaultValue={
                    edit.pattern?.date ||
                    (today() >= t.startsOn && today() <= t.endsOn ? today() : t.startsOn)
                  }
                />
              </label>
            )}
            <Select title="Пара" name="slotId" items={l['time-slots']} defaultValue={edit.slotId} />
            <Select
              title="Преподаватель"
              name="teacherId"
              items={l.teachers}
              defaultValue={edit.teacherId}
              required
            />
            <Select
              title="Аудитория"
              name="roomId"
              items={l.rooms}
              defaultValue={edit.roomId}
              required
            />
          </div>
          <details>
            <summary>Свободные аудитории</summary>
            <div className="row">
              <Select title="Корпус" items={l.buildings} name="buildingId" blank="Все" />
              <Select title="Тип" items={opts(rooms)} name="roomType" blank="Все" />
              <button type="button" onClick={search}>
                Проверить
              </button>
            </div>
            {free.map((x) => (
              <p key={x.id}>
                <button
                  type="button"
                  disabled={!x.available}
                  onClick={() => {
                    form.current!.roomId.value = x.id;
                    show([]);
                  }}
                >
                  {x.building} · {x.number} · {x.capacity} мест
                </button>{' '}
                {x.available ? 'Свободно' : x.conflicts.map(explain).join(', ')}
              </p>
            ))}
          </details>
          <label className="check">
            <input type="checkbox" name="pinned" defaultChecked={edit.pinned} />
            Закрепить при генерации
          </label>
          {a.message}
          <button className="primary" disabled={a.busy}>
            Сохранить
          </button>
          {edit.entryNo && (
            <button
              className="danger"
              type="button"
              onClick={() => {
                if (confirm('Удалить занятие?')) {
                  a.run(async () => {
                    await api(path, 'DELETE', undefined, edit.etag);
                    close();
                  });
                }
              }}
            >
              Удалить
            </button>
          )}
        </form>
      )}
    </Modal>
  );
}

function Batch({
  visibleGroups,
  termId,
  rows,
  plans,
  publish,
}: {
  termId: string;
  rows: Row[];
  plans: Row[];
  visibleGroups: Row[];
  publish: boolean;
}) {
  const l = useLook(),
    a = useAction(),
    nav = useNavigate(),
    [params] = useSearchParams();
  const drafts = rows.filter((v) => v.status === 'DRAFT');
  const selected = drafts.find((v) => v.id === params.get('draft'));
  const [groups, choose] = useState<Row>({}),
    [report, set] = useState<Row | null>(null),
    [pending, ask] = useState<Row[]>([]);
  const [choices, decide] = useState<Row>({}),
    [seconds, limit] = useState(30);
  const current = Object.keys(groups).length
    ? groups
    : selected
      ? { [selected.groupId]: selected.id }
      : {};
  const ids = Object.keys(current).filter((k) => current[k] !== false);

  function clear() {
    set(null);
    ask([]);
    decide({});
    a.reset();
  }

  function check() {
    a.run(async () => {
      if (!ids.length) {
        throw Error('Выберите хотя бы одну группу');
      }

      const sources = ids.map((k) => current[k]).filter(Boolean);
      if (sources.some((id) => !drafts.some((d) => d.id === id))) {
        throw Error('Список версий изменился. Выберите черновики заново.');
      }
      if (publish) {
        if (sources.length !== ids.length) {
          throw Error('Выберите черновик для каждой группы');
        }

        const body = {
          drafts: sources.map((id) => ({
            id,
            revision: drafts.find((d) => d.id === id)!.revision,
          })),
          changeDecisions: Object.values(choices),
        };
        const result = await api('publications/validate', 'POST', body);
        if (result.unresolved.length) {
          ask((old) => [
            ...old.filter((x) => !result.unresolved.some((y: Row) => y.changeId === x.changeId)),
            ...result.unresolved,
          ]);
        }

        set({ ...result, body, key: crypto.randomUUID() });
      } else {
        const missing = ids.filter((k) => !plans.some((p) => p.groupId === k));
        if (missing.length) {
          throw Error('Нет нагрузки для ' + missing.map((k) => label(l.groups, k)).join(', '));
        }

        const previews = await Promise.all(sources.map((id) => api('schedules/' + id)));
        const pins = previews.flatMap((x) => x.entries.filter((e: Row) => e.pinned));
        const total = plans
          .filter((x) => ids.includes(x.groupId))
          .reduce((n, x) => n + x.pairCount, 0);
        set({
          total,
          pins,
          valid: true,
          key: crypto.randomUUID(),
          body: { termId, groupIds: ids, sourceDraftIds: sources, timeLimitMs: seconds * 1000 },
        });
      }
    });
  }

  function send() {
    a.run(async () => {
      if (!report?.valid) {
        return;
      }
      if (publish) {
        if (!confirm('Опубликовать выбранные версии и архивировать предыдущие?')) {
          return;
        }

        const result = await api(
          'publications',
          'POST',
          { ...report.body, validationId: report.validationId },
          undefined,
          report.key,
        );
        set({ published: result.published });
        ask([]);
        decide({});
        choose({});
      } else {
        const result = await api('generations', 'POST', report.body, undefined, report.key);
        nav('/planning/generation/' + result.jobId);
      }
    });
  }

  return (
    <>
      <p>
        {publish
          ? 'Выберите по одному черновику для каждой группы. Проверка учитывает все выбранные версии вместе.'
          : 'Укажите группы и при необходимости выберите черновики с закреплёнными парами.'}
      </p>
      {ids.some((id) => !visibleGroups.some((g) => g.id === id)) && (
        <p role="status">
          Выбраны также группы вне фильтра ·{' '}
          {ids
            .filter((id) => !visibleGroups.some((g) => g.id === id))
            .map((id) => label(l.groups, id))
            .join(', ')}
        </p>
      )}
      <div className="choices">
        {visibleGroups.map((g) => {
          const list = drafts.filter((x) => x.groupId === g.id);
          return (
            <div key={g.id} className="inset">
              <label className="check">
                <input
                  type="checkbox"
                  checked={ids.includes(g.id)}
                  disabled={publish && !list.length}
                  onChange={(e) => {
                    clear();
                    choose({
                      ...current,
                      [g.id]: e.target.checked ? (publish ? list[0]?.id : '') : false,
                    });
                  }}
                />
                {g.label}
              </label>
              {ids.includes(g.id) ? (
                <>
                  <Select
                    title={publish ? 'Черновик' : 'Источник'}
                    items={versionOptions(list)}
                    blank={publish ? undefined : 'Без закреплений'}
                    value={current[g.id] || ''}
                    onChange={(e) => {
                      clear();
                      choose({ ...current, [g.id]: e.target.value });
                    }}
                  />
                  {current[g.id] && <Link to={url(current[g.id])}>Открыть версию</Link>}
                </>
              ) : (
                <small>
                  {publish
                    ? list.length + ' черн.'
                    : plans.filter((p) => p.groupId === g.id).reduce((s, r) => s + r.pairCount, 0) +
                      ' пар в плане'}
                </small>
              )}
            </div>
          );
        })}
      </div>
      {!publish && (
        <label>
          Лимит поиска, секунд
          <input
            type="number"
            min="1"
            max="120"
            value={seconds}
            onChange={(e) => {
              clear();
              limit(+e.target.value);
            }}
          />
        </label>
      )}
      {pending.map((x) => (
        <Decision
          key={x.changeId}
          x={x}
          update={(v: Row) => {
            set(null);
            decide({ ...choices, [x.changeId]: v });
          }}
        />
      ))}
      {a.message}
      <div className="row">
        <button
          onClick={check}
          disabled={a.busy || !Number.isInteger(seconds) || seconds < 1 || seconds > 120}
        >
          Проверить
        </button>
        <button className="primary" disabled={!report?.valid || a.busy} onClick={send}>
          {publish ? 'Опубликовать' : 'Сформировать'}
        </button>
      </div>
      {report?.published && (
        <p role="status">
          Опубликованы версии № {report.published.join(', ')}.{' '}
          <Link to="/calendar">Открыть расписание</Link>
        </p>
      )}
      {report?.total && (
        <p>
          План · {report.total} пар. Закреплённых строк · {report.pins.length}. Доступность проверит
          генератор.
        </p>
      )}
      {report?.versions && (
        <>
          <h3>{report.valid ? 'Можно публиковать' : 'Нужно исправить'}</h3>
          {report.versions.map((v: Row) => (
            <p key={v.draftId}>
              <Link to={url(v.draftId)}>
                {label(l.groups, v.groupId)} · № {v.draftId}
              </Link>{' '}
              · Пар: {v.count} {v.replaces ? ' · заменит № ' + v.replaces : ' · первая публикация'}
            </p>
          ))}
          {report.conflicts.map((x: Row, i: number) => (
            <p className="error" key={i}>
              № {x.scheduleId} · {explain(x)}
            </p>
          ))}
          {!!report.deviations.length && (
            <Table
              cols={['Версия', 'Нагрузка', 'Не хватает', 'Избыток']}
              rows={report.deviations.map((x: Row) => [
                x.scheduleId,
                x.loadId,
                x.missing,
                x.excess,
              ])}
            />
          )}
        </>
      )}
    </>
  );
}

function Decision({ x, update }: { x: Row; update: (v: Row) => void }) {
  const [keep, toggle] = useState(true),
    l = useLook(),
    q = useData('schedules/' + x.draftId);
  const [v, set] = useState<Row>({});

  function apply(next: Row, k: boolean) {
    set(next);
    toggle(k);
    update(
      k
        ? {
            changeId: x.changeId,
            action: 'keep',
            draftId: x.draftId,
            entryNo: +(next.entryNo || x.entryNo),
            originalDate: next.date || x.original.date,
          }
        : { changeId: x.changeId, action: 'discard', reason: next.reason || '' },
    );
  }

  return (
    <div className="inset stack">
      <strong>
        № {x.draftId} · {label(l.disciplines, x.disciplineId)} · {fmt(x.original.date)} →{' '}
        {x.cancelled ? 'Отмена' : fmt(x.date) + ' · пара ' + x.slotId}
      </strong>
      <div className="row">
        <Select
          title="Решение"
          items={opts({ keep: 'Сохранить', discard: 'Исключить' })}
          blank="Выберите"
          onChange={(e) => apply(v, e.target.value !== 'discard')}
        />
        {keep ? (
          <>
            <Select
              title="Строка черновика"
              items={(q.data?.entries || []).map((e: Row) => ({
                id: e.entryNo,
                label: '№ ' + e.entryNo + ' · ' + entryName(e.pattern) + ' · пара ' + e.slotId,
              }))}
              value={v.entryNo || x.entryNo}
              onChange={(e) => apply({ ...v, entryNo: e.target.value }, true)}
            />
            <label>
              Дата в черновике
              <input
                type="date"
                value={v.date || x.original.date}
                onChange={(e) => apply({ ...v, date: e.target.value }, true)}
              />
            </label>
          </>
        ) : (
          <label>
            Причина
            <input
              value={v.reason || ''}
              onChange={(e) => apply({ ...v, reason: e.target.value }, false)}
            />
          </label>
        )}
      </div>
    </div>
  );
}

function Job({ id }: { id: string }) {
  const path = 'generations/' + id,
    q = useData(path, true),
    l = useLook(),
    a = useAction(),
    j = q.data,
    r = j?.result;
  if (!j) {
    return <Status q={q} />;
  }

  return (
    <>
      <Link to="/planning/generation">← Новая генерация</Link>
      <h1>Расчёт № {id}</h1>
      <section className="panel stack">
        <h2>
          {states[j.status]} · {j.progress}%
        </h2>
        <progress max={100} value={j.progress} />
        {j.stale && (
          <p className="error">
            Данные изменились во время расчёта. Проверьте версии перед публикацией.
          </p>
        )}
        {r && (
          <p>
            Назначено {r.assigned || 0} из {r.planned || 0} {r.code && explain(r)}
          </p>
        )}
        {r?.issues?.map((e: Row, i: number) => (
          <p key={i}>{explain(e)}</p>
        ))}
        {['RUNNING', 'QUEUED'].includes(j.status) && (
          <button
            disabled={j.cancelRequested || a.busy}
            onClick={() => a.run(() => api(path + '/cancel', 'POST'))}
          >
            Остановить
          </button>
        )}
        {j.decisionRequired && (
          <div className="row">
            {['save', 'discard'].map((action) => (
              <button
                key={action}
                onClick={() => a.run(() => api(path + '/resolve', 'POST', { action }))}
              >
                {action === 'save' ? 'Сохранить часть' : 'Отказаться'}
              </button>
            ))}
          </div>
        )}
        {a.message}
        <div className="row">
          {r?.draftIds?.map((id: string) => (
            <Link className="btn" key={id} to={url(id)}>
              Черновик № {id}
            </Link>
          ))}
        </div>
        {r?.items && (
          <Table
            cols={['Группа', 'Нагрузка', 'План', 'Назначено', 'Осталось', 'Причина']}
            rows={r.items.map((x: Row) => [
              label(l.groups, x.groupId),
              <Link to={'/planning/loads?group=' + x.groupId}>№ {x.loadId}</Link>,
              x.planned,
              x.assigned,
              x.missing,
              states[x.reason] || x.reason || '—',
            ])}
          />
        )}
      </section>
    </>
  );
}

const events: Row = {
  PUBLISH: 'Публикация',
  ARCHIVE: 'Архивация',
  CHANGE_INSERT: 'Изменение',
  CHANGE_UPDATE: 'Правка',
  CHANGE_DELETE: 'Восстановление',
  DECISION_KEEP: 'Сохранено',
  DECISION_DISCARD: 'Исключено',
};

function Audit() {
  const l = useLook(),
    [params, set] = useSearchParams(),
    q = useData('audit?' + params),
    f = Object.fromEntries(params);
  const show = (r: Row) =>
    !r
      ? '—'
      : r.date
        ? [
            r.cancelled ? 'Отменено' : fmt(r.date) + ' · ' + r.slotId + ' пара',
            label(l.teachers, r.teacherId),
            label(l.rooms, r.roomId),
            r.reason,
          ]
            .filter(Boolean)
            .join(' · ')
        : r.reason ||
          (r.replacementId && '№ ' + r.replacementId) ||
          (r.revision && 'Редакция ' + r.revision) ||
          r.action ||
          '—';

  return (
    <>
      <h1>Журнал изменений</h1>
      <section className="panel stack">
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            set(query(fields(e.currentTarget)));
          }}
        >
          <label>
            С<input name="from" type="date" defaultValue={f.from} />
          </label>
          <label>
            По
            <input name="to" type="date" defaultValue={f.to} />
          </label>
          <Select
            title="Группа"
            name="groupId"
            items={l.groups}
            blank="Все"
            defaultValue={f.groupId}
          />
          <Select
            title="Событие"
            name="action"
            items={opts(events)}
            blank="Все"
            defaultValue={f.action}
          />
          <label>
            № автора
            <input type="number" min="1" name="actorId" defaultValue={f.actorId} />
          </label>
          <button>Применить</button>
        </form>
        <Status q={q} />
        <Table
          cols={['Время', 'Автор', 'Версия', 'Действие', 'Было', 'Стало']}
          rows={(q.data?.items || []).map((r: Row) => [
            stamp(r.happenedAt),
            r.actorId,
            <Link to={url(r.scheduleId)}>
              {label(l.groups, r.groupId)} · № {r.scheduleId}
            </Link>,
            events[r.action],
            show(r.before),
            show(r.after),
          ])}
        />
        {q.data?.nextCursor && (
          <button onClick={() => set({ ...f, cursor: q.data!.nextCursor })}>Далее</button>
        )}
      </section>
    </>
  );
}
