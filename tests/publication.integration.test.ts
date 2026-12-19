import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { Database } from '../backend/src/infrastructure/database.ts';
import { createApi } from '../backend/src/api/app.ts';

const port = Number(process.env.TEST_DB_PORT);

if (!port || port === 55433) {
  throw Error('Запускайте через npm run test:integration');
}

const origin = 'http://127.0.0.1:3000';

async function fixture(database: string) {
  const options = { host: '127.0.0.1', port, database };
  const owner = new pg.Pool({
    ...options,
    user: 'postgres',
    password: process.env.TEST_DB_OWNER_PASSWORD,
  });
  const api = createApi({
    database: new Database({
      ...options,
      user: 'timetable_api',
      password: process.env.TEST_DB_API_PASSWORD!,
      max: 4,
    }),
  });
  after(async () => {
    await api.close();
    await owner.end();
  });
  await owner.query('UPDATE timetable.user_account SET must_change_password = false');

  async function login(name: string, role: string) {
    const r = await api.inject({
      method: 'POST',
      url: '/api/v1/session',
      headers: { origin },
      payload: { login: name, password: process.env['TEST_' + role + '_PASSWORD'] },
    });
    assert.equal(r.statusCode, 200);
    const cookie = String(r.headers['set-cookie']).split(';')[0]!;

    return async (
      method: 'PATCH' | 'PUT' | 'POST' | 'GET' | 'DELETE',
      path: string,
      status: number | number[],
      payload?: object,
      tag?: string,
    ) => {
      const result = await api.inject({
        method,
        url: '/api/v1/' + path,
        headers: {
          origin,
          cookie,
          'x-csrf-token': r.json().csrfToken,
          ...(tag ? { [path === 'publications' ? 'idempotency-key' : 'if-match']: tag } : {}),
        },
        ...(payload ? { payload } : {}),
      });
      assert(
        [status].flat().includes(result.statusCode),
        result.statusCode + ' ' + method + ' ' + path + ' ' + result.body.slice(0, 300),
      );

      return {
        status: result.statusCode,
        data: result.body ? result.json() : null,
        tag: result.headers.etag as string,
      };
    };
  }

  return { owner, login, close: () => api.close(), call: await login('dispatcher', 'DISPATCHER') };
}

const { owner, login, call, close } = await fixture('publication_b');
const other = await login('dispatcher', 'DISPATCHER');

const day = (
  await owner.query(`
    UPDATE timetable.academic_term
    SET
      starts_on = date_trunc('week', now() AT TIME ZONE 'Europe/Minsk')::date -7,
      ends_on = date_trunc('week', now() AT TIME ZONE 'Europe/Minsk')::date + 100
    RETURNING
      starts_on::text past,
      (starts_on + 21)::text future,
      (starts_on + 22)::text moved,
      (starts_on + 23)::text blocked,
      (starts_on + 24)::text extra
  `)
).rows[0];

await owner.query(`
  DELETE FROM timetable.teacher_block;

  UPDATE timetable.study_load
  SET
    pair_count = CASE
      WHEN group_id = 1 THEN 2
      ELSE 1
    END
`);

await owner.query(
  `
    INSERT INTO
      timetable.teacher_block (teacher_id, slot_id, block_date)
    VALUES
      (2, 1, $1)
  `,
  [day.blocked],
);

async function draft(groupId: string, sourceId?: string) {
  return (await call('POST', 'schedules', 201, { groupId, termId: '1', sourceId })).data
    .id as string;
}

const get = async (path: string) => (await call('GET', path, 200)).data;
const detail = (id: string) => get('schedules/' + id);

async function entry(
  id: string,
  loadId: string,
  teacherId: string,
  roomId: string,
  date: string,
  slotId = 1,
) {
  const view = await call('GET', 'schedules/' + id, 200);
  await call(
    'POST',
    'schedules/' + id + '/entries',
    201,
    { loadId, teacherId, roomId, slotId, pattern: { kind: 'once', date } },
    view.tag,
  );
}

async function batch(ids: string[], changeDecisions: object[] = []) {
  const drafts = await Promise.all(
    ids.map(async (id) => ({ id, revision: (await detail(id)).revision })),
  );
  return { drafts, changeDecisions };
}

const validate = async (body: object) =>
  (await call('POST', 'publications/validate', 200, body)).data;

async function reviewed(ids: string[], choices: object[] = []) {
  const body = await batch(ids, choices);
  const review = await validate(body);
  assert.equal(review.valid, true, JSON.stringify(review));

  return { ...body, validationId: review.validationId };
}

const publish = async (body: object, key: string) =>
  (await call('POST', 'publications', 201, body, key)).data;

async function lesson(group: string, date: string) {
  const r = await owner.query(
    `
      SELECT
        occurrence_id
      FROM
        timetable.actual_lesson
      WHERE
        group_id = $1
        AND lesson_date = $2
    `,
    [group, date],
  );
  assert.equal(r.rowCount, 1);

  return 'calendar/lessons/' + r.rows[0].occurrence_id;
}

const put = async (path: string, body: object, status = 200) =>
  call('PUT', path + '/change', status, body, (await call('GET', path, 200)).tag);

const restore = async (path: string, status = 204) =>
  call('DELETE', path + '/change', status, undefined, (await call('GET', path, 200)).tag);

const g = await draft('1'),
  d = await draft('4');

test('T23. Пустая версия, недостаток и избыток по разным строкам, права', async () => {
  const student = await login('student1', 'STUDENT');
  await student('GET', 'audit', 403);
  await student('POST', 'publications/validate', 403, await batch([g]));
  assert.equal((await validate(await batch([g]))).conflicts[0].code, 'EMPTY_SCHEDULE');
  await owner.query(`
    INSERT INTO
      timetable.study_load (group_id, term_id, discipline_id, lesson_type, pair_count)
    VALUES
      (1, 1, 1, 'SEMINAR', 1)
  `);
  const bad = await draft('1');
  for (const date of [day.past, day.future, day.extra]) {
    await entry(bad, '1', '1', '2', date);
  }

  const report = await validate(await batch([bad]));
  assert.equal(report.valid, false);
  assert.deepEqual(
    report.deviations.map((i: { missing: number; excess: number }) => [i.missing, i.excess]),
    [
      [0, 1],
      [1, 0],
    ],
  );
  await owner.query("DELETE FROM timetable.study_load WHERE lesson_type = 'SEMINAR'");
});

test('T31. Совместная публикация, повтор, отклонение устаревшей проверки', async () => {
  await entry(g, '1', '1', '2', day.past);
  await entry(g, '1', '1', '2', day.future);
  await entry(d, '4', '3', '1', day.future);
  const stale = await reviewed([g, d]);
  await owner.query('UPDATE timetable.room SET capacity = capacity WHERE room_id = 1');
  await call('POST', 'publications', 409, stale, 'stale');
  const body = await reviewed([g, d]);
  const result = await publish(body, 'initial');
  assert.deepEqual(result.published, [g, d]);
  assert.deepEqual(await publish(body, 'initial'), result);
  await call('POST', 'publications', 409, stale, 'initial');
  assert.equal((await get('audit?action=PUBLISH')).items.length, 2);
});

test('T27. Защита прошлого, замена, отказ при недоступности и перенос одной пары', async () => {
  await put(await lesson('1', day.past), { cancelled: true }, 409);
  const path = await lesson('1', day.future);
  const first = await call('GET', path, 200);
  await put(path, { teacherId: '2', reason: 'служебная запись' });
  await other('PUT', path + '/change', 412, { roomId: '5' }, first.tag);
  const failed = await put(path, { teacherId: '2', date: day.blocked }, 409);
  assert.equal(failed.data.code, 'TEACHER_UNAVAILABLE');
  assert.equal((await get(path)).current.teacherId, '2');
  await put(path, { teacherId: '2', date: day.moved, roomId: '5' });
  assert.equal(await lesson('1', day.moved), path);
  assert.equal((await get(path)).current.roomId, '5');
  const events = (await get('audit?groupId=1')).items;
  assert.deepEqual(
    events.map((e: { action: string }) => e.action),
    ['CHANGE_UPDATE', 'CHANGE_INSERT', 'PUBLISH'],
  );
  assert.equal(events[1].before.teacherId, '1');
  assert.equal(events[1].after.teacherId, '2');
  assert.equal(events[0].after.date, day.moved);
  assert.equal(events[0].before.reason, 'служебная запись');
  assert(!JSON.stringify(await get(path)).includes('служебная запись'));
});

test('T25–26. Сохранение истории, совместная замена, решение и архив', async () => {
  const a = await draft('1', g),
    b = await draft('4', d);
  const card = await call('GET', 'schedules/' + a, 200);
  await call('PATCH', 'schedules/' + a + '/entries/1', 409, { roomId: '5' }, card.tag);
  const diff = await get('schedules/' + g + '/diff?otherId=' + a);
  assert.equal(diff.changesBefore.length, 1);
  assert.equal(diff.changed[0].before.date, day.moved);
  const report = await validate(await batch([a, b]));
  assert.equal(report.unresolved.length, 1);
  const choice = {
    changeId: report.unresolved[0].changeId,
    action: 'keep',
    draftId: a,
    entryNo: 2,
    originalDate: day.future,
  };
  const proposed = await reviewed([a, b], [choice]);
  await owner.query(
    `
      UPDATE timetable.schedule_entry
      SET
        room_id = 5
      WHERE
        schedule_id = $1
        AND entry_no = 1
    `,
    [a],
  );
  assert.equal(
    (await validate(await batch([a, b], [choice]))).conflicts[0].code,
    'HISTORY_CHANGED',
  );
  await call('POST', 'publications', 412, proposed, 'old');
  await owner.query(
    `
      UPDATE timetable.schedule_entry
      SET
        room_id = 2
      WHERE
        schedule_id = $1
        AND entry_no = 1
    `,
    [a],
  );
  await owner.query(
    `
      UPDATE timetable.schedule_entry
      SET
        room_id = 5,
        single_date = $2
      WHERE
        schedule_id = $1
    `,
    [b, day.moved],
  );
  const bad = await batch([a, b], [choice]);
  const conflict = await validate(bad);
  assert.equal(conflict.conflicts[0].code, 'ROOM_BUSY');
  await call('POST', 'publications', 409, { ...bad, validationId: proposed.validationId }, 'bad');
  for (const id of [g, d]) {
    assert.equal((await detail(id)).status, 'PUBLISHED');
  }

  await owner.query(
    `
      UPDATE timetable.schedule_entry
      SET
        room_id = 1,
        single_date = $2
      WHERE
        schedule_id = $1
    `,
    [b, day.future],
  );
  const final = await reviewed([a, b], [choice]);
  // Имитируем сбой последней записи после архивации, пересчёта занятий, бронирования и аудита.
  await owner.query(`CREATE FUNCTION public.fail_confirmation() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected rollback' USING ERRCODE='23514'; END $$;
    CREATE TRIGGER fail_confirmation BEFORE INSERT ON timetable.operation_request
      FOR EACH ROW EXECUTE FUNCTION public.fail_confirmation()`);
  try {
    await call('POST', 'publications', 422, final, 'replace');
    for (const id of [g, d]) {
      assert.equal((await detail(id)).status, 'PUBLISHED');
    }

    for (const id of [a, b]) {
      assert.equal((await detail(id)).status, 'DRAFT');
    }

    assert.equal((await get('audit?action=ARCHIVE')).items.length, 0);
    await lesson('1', day.moved);
  } finally {
    await owner.query(
      'DROP TRIGGER fail_confirmation ON timetable.operation_request; DROP FUNCTION public.fail_confirmation()',
    );
  }

  const result = await publish(final, 'replace');
  assert.deepEqual(result.archived.sort(), [g, d].sort());
  for (const id of [g, d]) {
    assert.equal((await detail(id)).status, 'ARCHIVED');
  }

  const path = await lesson('1', day.moved);
  assert.equal((await get(path)).current.teacherId, '2');
  assert.equal((await get('audit?action=DECISION_KEEP')).items.length, 1);
  await restore(path);
});

test('T28. При конфликте восстановления отмена остаётся, при освобождении аудитории снимается', async () => {
  const a = await lesson('1', day.future),
    b = await lesson('4', day.future);
  await put(a, { cancelled: true });
  await put(b, { roomId: '2' });
  assert.equal((await restore(a, 409)).data.code, 'ROOM_BUSY');
  assert.equal((await get(a)).cancelled, true);
  await restore(b);
  await restore(a);
  assert.equal(await lesson('1', day.future), a);
});

test('T24. Два сеанса конкурируют за одну аудиторию', async () => {
  const a = await draft('2'),
    b = await draft('3');
  await entry(a, '2', '1', '3', day.extra, 2);
  await entry(b, '3', '2', '3', day.extra, 2);
  const x = await reviewed([a]),
    y = await reviewed([b]);
  const results = await Promise.all([
    call('POST', 'publications', [201, 409], x, 'race1'),
    other('POST', 'publications', [201, 409], y, 'race2'),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  assert.equal(results.find((r) => r.status === 409)!.data.conflicts[0].code, 'ROOM_BUSY');
  assert.deepEqual([(await detail(a)).status, (await detail(b)).status].sort(), [
    'DRAFT',
    'PUBLISHED',
  ]);
});

test('Сохранённая отмена требует компенсации, исключение требует причины', async () => {
  const path = await lesson('4', day.future);
  await put(path, { cancelled: true });
  const old = (await get('schedules?groupId=4&status=PUBLISHED')).items[0].id;
  const copy = await draft('4', old);
  const changeId = (await validate(await batch([copy]))).unresolved[0].changeId;
  const keep = { changeId, action: 'keep', draftId: copy, entryNo: 1, originalDate: day.future };
  const incomplete = await validate(await batch([copy], [keep]));
  assert.equal(incomplete.deviations[0].missing, 1);
  await entry(copy, '4', '3', '1', day.extra, 3);
  await publish(await reviewed([copy], [keep]), 'keep-cancellation');
  assert.equal((await detail(copy)).summary.totals.assigned, 1);
  const fresh = await draft('4', copy);
  const change = (await validate(await batch([fresh]))).unresolved[0];
  const discard = { changeId: change.changeId, action: 'discard', reason: ' ' };
  await call('POST', 'publications/validate', 422, await batch([fresh], [discard]));
  const view = await call('GET', 'schedules/' + fresh, 200);
  await call('DELETE', 'schedules/' + fresh + '/entries/2', 204, undefined, view.tag);
  discard.reason = 'Вернуться к исходному дню';
  await publish(await reviewed([fresh], [discard]), 'discard');
  assert.equal((await get('audit?action=DECISION_DISCARD')).items[0].after.reason, discard.reason);
  assert.equal((await get(await lesson('4', day.future))).cancelled, false);
});

test('Копия серии защищает прошлую неделю и позволяет править будущую', async () => {
  const active = (await get('schedules?status=PUBLISHED')).items;
  const group = active.some((r: { groupId: string }) => r.groupId === '2') ? '3' : '2';
  const id = await draft(group);
  const card = await call('GET', 'schedules/' + id, 200);
  await call(
    'POST',
    'schedules/' + id + '/entries',
    201,
    {
      loadId: group,
      teacherId: '1',
      roomId: '4',
      slotId: 4,
      pattern: { kind: 'weekly', dayOfWeek: 1, weekType: 'ALL' },
    },
    card.tag,
  );
  await owner.query(
    `
      UPDATE timetable.study_load
      SET
        pair_count = (
          SELECT
            count(*)
          FROM
            timetable.expanded_entry
          WHERE
            schedule_id = $1
        )
      WHERE
        group_id = $2
    `,
    [id, group],
  );
  await publish(await reviewed([id]), 'weekly');
  const copy = await draft(group, id);
  const view = await call('GET', 'schedules/' + copy, 200);
  const future = view.data.entries.find(
    (r: { pattern: { date: string } }) => r.pattern.date === day.future,
  );
  await call('PATCH', 'schedules/' + copy + '/entries/1', 409, { slotId: 5 }, view.tag);
  await call(
    'PATCH',
    'schedules/' + copy + '/entries/' + future.entryNo,
    200,
    { slotId: 5 },
    view.tag,
  );
  assert.equal((await validate(await batch([copy]))).valid, true);
});

test('T32. После перезапуска API видны перенос, автор, журнал и версия', async () => {
  const path = await lesson('1', day.future);
  await put(path, { date: day.moved, slotId: 3, reason: 'Проверка перезапуска' });
  const before = await get('schedules?groupId=1&status=PUBLISHED');
  await close();
  const restarted = await fixture('publication_b');
  const current = (await restarted.call('GET', path, 200)).data;
  assert.equal(current.current.date, day.moved);
  assert.equal(current.current.slotId, 3);
  const versions = (await restarted.call('GET', 'schedules?groupId=1&status=PUBLISHED', 200)).data;
  assert.deepEqual(versions, before);
  const event = (await restarted.call('GET', 'audit?groupId=1&action=CHANGE_INSERT', 200)).data
    .items[0];
  assert.equal(event.scheduleId, versions.items[0].id);
  assert(event.actorId);
  assert.equal(event.after.reason, 'Проверка перезапуска');
});
