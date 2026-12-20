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
      method: 'POST' | 'GET' | 'DELETE' | 'PATCH',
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
          ...(tag ? { 'if-match': tag } : {}),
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

  return { login, call: await login('dispatcher', 'DISPATCHER') };
}

const b = await fixture('planning_b');
const a = await fixture('calendar_a');
const call = b.call;

const draft = async (groupId: string) => {
  const result = await call('POST', 'schedules', 201, { groupId, termId: '1' });
  return { url: 'schedules/' + result.data.id, id: result.data.id, tag: result.tag };
};

const once = (date: string) => ({ kind: 'once', date });
const weekly = (weekType: string) => ({ kind: 'weekly', dayOfWeek: 1, weekType });

const lecture = {
  loadId: '1',
  teacherId: '1',
  roomId: '2',
  slotId: 1,
  pattern: weekly('ODD'),
  pinned: true,
};

test('T14. Права, дубликат нагрузки, целое число пар, изменение и удаление', async () => {
  for (const [name, role] of [
    ['admin', 'ADMIN'],
    ['student1', 'STUDENT'],
    ['teacher1', 'TEACHER'],
  ] as const) {
    const denied = await b.login(name, role);
    await denied('GET', 'loads', 403);
    await denied('POST', 'schedules', 403, { groupId: '1', termId: '1' });
    await denied('GET', 'availability/rooms', 403);
  }

  const plan = {
    groupId: '1',
    termId: '1',
    disciplineId: '1',
    lessonType: 'LECTURE',
    pairCount: 10,
  };
  await call('POST', 'loads', 409, plan);
  for (const pairCount of [0, 1.5, -1]) {
    await call('POST', 'loads', 400, { ...plan, pairCount });
  }

  const newLoad = await call('POST', 'loads', 201, {
    ...plan,
    lessonType: 'SEMINAR',
    requiredRoomType: 'GENERAL',
  });
  const url = 'loads/' + newLoad.data.id;
  const edited = await call(
    'PATCH',
    url,
    200,
    { pairCount: 6, requiredRoomType: null },
    newLoad.tag,
  );
  assert.equal(edited.data.pairCount, 6);
  assert.equal(edited.data.requiredRoomType, null);
  await call('DELETE', url, 412, undefined, newLoad.tag);
  await call('DELETE', url, 204, undefined, edited.tag);
  await call('GET', url, 404);
  assert.equal((await call('GET', 'loads?groupId=1&termId=1', 200)).data.items.length, 1);
});

test('T16, T19. Вместимость, допуск, блокировка, чётность, закрепление и баланс по датам', async () => {
  const s = await draft('1');
  const path = s.url + '/entries';
  const fail = async (change: object, code: string) => {
    const r = await call('POST', path, 409, { ...lecture, ...change }, s.tag);
    assert.equal(r.data.code, code);

    return r.data;
  };
  assert.equal((await fail({ roomId: '1' }, 'ROOM_CAPACITY')).details.missing, 6);
  await fail({ teacherId: '3' }, 'NO_TEACHER_PERMISSION');
  await fail({ slotId: 5, pattern: once('2026-09-02') }, 'TEACHER_UNAVAILABLE');
  await call('POST', path, 422, { ...lecture, pattern: once('2026-09-06') }, s.tag);
  await call('POST', path, 422, { ...lecture, loadId: '2' }, s.tag);
  await call('POST', path, 428, lecture);
  const odd = await call('POST', path, 201, lecture, s.tag);
  assert.equal(odd.data.dates.length, 9);
  assert.equal(odd.data.pinned, true);
  await call('POST', path, 412, lecture, s.tag);
  const summary = async () =>
    (await call('GET', 'loads/summary?scheduleId=' + s.id, 200)).data.totals;
  assert.deepEqual(await summary(), { planned: 10, assigned: 9, missing: 1, excess: 0 });
  const even = await call('POST', path, 201, { ...lecture, pattern: weekly('EVEN') }, odd.tag);
  assert.equal(even.data.dates.length, 8);
  assert.equal((await summary()).excess, 7);
  const all = await call('POST', path, 409, { ...lecture, pattern: weekly('ALL') }, even.tag);
  assert.equal(new Set(all.data.conflicts.map((x: { date: string }) => x.date)).size, 17);
  const edit = await call(
    'PATCH',
    path + '/2',
    200,
    { pattern: once('2026-09-07'), pinned: false },
    even.tag,
  );
  assert.deepEqual(await summary(), { planned: 10, assigned: 10, missing: 0, excess: 0 });
  const card = await call('GET', s.url, 200);
  assert.equal(card.data.entries[1].conflicts.length, 0);
  assert.equal(card.data.entries[1].pinned, false);
  const copy = await call('POST', 'schedules', 201, { groupId: '1', termId: '1', sourceId: s.id });
  const copied = await call('GET', 'schedules/' + copy.data.id, 200);
  assert.equal(copied.data.entries[0].pinned, true);
  assert.equal(copied.data.summary.totals.assigned, 10);
  await call('DELETE', 'schedules/' + copy.data.id, 204, undefined, copied.tag);
  const del = await call('DELETE', path + '/2', 204, undefined, edit.tag);
  assert.equal((await summary()).missing, 1);
  await call('DELETE', s.url, 204, undefined, del.tag);
});

test('T17, T18. Выбранные черновики, общая пара и независимые подгруппы', async () => {
  const g = await draft('1'),
    left = await draft('2'),
    right = await draft('3');
  const lab = { ...lecture, loadId: '2', roomId: '3', pattern: once('2026-09-08'), slotId: 2 };
  const leftPath = left.url + '/entries';
  assert.equal(
    (await call('POST', leftPath, 409, { ...lab, roomId: '2' }, left.tag)).data.code,
    'ROOM_TYPE',
  );
  await call('POST', leftPath, 201, lab, left.tag);
  const rightPath = right.url + '/entries?draftIds=' + left.id;
  const parallel = { ...lab, loadId: '3', teacherId: '2', roomId: '4' };
  assert.equal(
    (await call('POST', rightPath, 409, { ...parallel, teacherId: '1' }, right.tag)).data.code,
    'TEACHER_BUSY',
  );
  assert.equal(
    (await call('POST', rightPath, 409, { ...parallel, roomId: '3' }, right.tag)).data.code,
    'ROOM_BUSY',
  );
  await call('POST', rightPath, 201, parallel, right.tag);
  const whole = { ...lecture, pattern: lab.pattern, slotId: 2 };
  const blocked = await call(
    'POST',
    g.url + '/entries?draftIds=' + left.id + ',' + right.id,
    409,
    whole,
    g.tag,
  );
  assert.equal(
    blocked.data.conflicts.filter((x: { code: string }) => x.code === 'GROUP_BUSY').length,
    2,
  );
  const accepted = await call('POST', g.url + '/entries', 201, whole, g.tag);
  const search =
    'availability/rooms?groupId=1&slotId=2&loadId=1&dates=2026-09-08,2026-09-15&scheduleId=' + g.id;
  const result = await call('GET', search, 200);
  assert.deepEqual(result.data.freeRoomIds, []);
  assert.equal(
    result.data.items.find((room: { id: string }) => room.id === '2').conflicts[0].date,
    '2026-09-08',
  );
  const editing = await call('GET', search + '&entryNo=1&buildingId=1', 200);
  assert.deepEqual(editing.data.freeRoomIds, ['2']);
  await call('DELETE', g.url, 204, undefined, accepted.tag);
});

test('T13. Опубликованная версия учитывает отмену, брони других групп и защиту от правок', async () => {
  const summary = await a.call('GET', 'loads/summary?scheduleId=1', 200);
  assert.deepEqual(summary.data.totals, { planned: 408, assigned: 407, missing: 1, excess: 0 });
  const published = await a.call('GET', 'schedules/1', 200);
  await a.call('DELETE', 'schedules/1', 409, undefined, published.tag);
  const query = 'availability/rooms?groupId=1&termId=1&slotId=1&dates=2026-09-07';
  const rooms = await a.call('GET', query, 200);
  assert(rooms.data.freeRoomIds.includes('1'));
  assert(!rooms.data.freeRoomIds.includes('2'));
});

test('Одна ревизия черновика не допускает две конкурентные записи', async () => {
  const s = await draft('1');
  const results = await Promise.all(
    ['2026-09-10', '2026-09-11'].map((date) =>
      call('POST', s.url + '/entries', [201, 412], { ...lecture, pattern: once(date) }, s.tag),
    ),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 412]);
  const saved = await call('GET', s.url, 200);
  assert.equal(saved.data.entries.length, 1);
  await call('DELETE', s.url, 204, undefined, saved.tag);
});

test('Поиск серии определяет семестр из дат и проверяет каждую дату', async () => {
  const path =
    'availability/rooms?groupId=1&slotId=5&loadId=1&teacherId=1&dates=2026-09-01,2026-09-02';
  const rooms = await call('GET', path, 200);
  assert.deepEqual(rooms.data.freeRoomIds, []);
  const hall = rooms.data.items.find((room: { id: string }) => room.id === '2');
  assert.equal(hall.conflicts.length, 1);
  assert.equal(hall.conflicts[0].code, 'TEACHER_UNAVAILABLE');
  assert.equal(hall.conflicts[0].date, '2026-09-02');
  const simple = await call('GET', 'availability/rooms?groupId=1&slotId=5&dates=2026-09-01', 200);
  assert.deepEqual(simple.data.freeRoomIds.sort(), ['2', '5']);
  await call('GET', path + ',2027-01-01', 422);
});

test('T09. А — преподаватель №19 недоступен 2 сентября и свободен 3 сентября', async () => {
  const draft = await a.call('POST', 'schedules', 201, { groupId: '1', termId: '1' });
  const url = 'schedules/' + draft.data.id;
  const entry = (date: string) => ({ ...lecture, teacherId: '19', slotId: 5, pattern: once(date) });
  const blocked = await a.call('POST', url + '/entries', 409, entry('2026-09-02'), draft.tag);
  assert.equal(blocked.data.code, 'TEACHER_UNAVAILABLE');
  const saved = await a.call('POST', url + '/entries', 201, entry('2026-09-03'), draft.tag);
  await a.call('DELETE', url, 204, undefined, saved.tag);
});

test('T03. Студент не может прочитать черновик или включить его в экспорт', async () => {
  const s = await draft('1');
  const student = await b.login('student1', 'STUDENT');
  await student('GET', s.url, 403);
  const query = 'calendar/export?scope=mine&from=2026-08-31&to=2026-09-05&revision=1&format=pdf';
  await student('GET', query + '&scheduleId=' + s.id, 400);
  await student('GET', 'teachers/2/blocks?from=2026-08-31&to=2026-09-05', 403);
  await call('DELETE', s.url, 204, undefined, s.tag);
});
