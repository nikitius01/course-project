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
          ...(tag ? { 'idempotency-key': tag } : {}),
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

  return { owner, login, call: await login('dispatcher', 'DISPATCHER') };
}

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';

const { call, login, owner } = await fixture('generation_b');

const worker = () =>
  promisify(execFile)(process.execPath, ['tests/generation-worker.ts'], { timeout: 15000 });

const plan = { termId: '1', groupIds: ['1', '2', '3', '4'] };

const submit = async (key: string, params: object = plan) =>
  'generations/' + (await call('POST', 'generations', 202, params, key)).data.jobId;

const get = async (url: string) => (await call('GET', url, 200)).data;

test('Очередь. Права, ключ запроса и повторная отмена до запуска', async () => {
  await (
    await login('student1', 'STUDENT')
  )('POST', 'generations', 403, plan, 'student');
  await call('POST', 'generations', 422, plan);
  await call('POST', 'generations', 400, { ...plan, groupIds: ['1', '1'] }, 'bad');
  const url = await submit('queue');
  assert.equal(await submit('queue'), url);
  await call('POST', 'generations', 409, { ...plan, timeLimitMs: 20 }, 'queue');
  for (let i = 0; i < 2; i++) {
    assert.equal((await call('POST', url + '/cancel', 200)).data.status, 'CANCELLED');
  }
});

test('T20. Без допуска по сетям сохранены 26 пар из 30', async () => {
  await owner.query('DELETE FROM timetable.teacher_discipline WHERE discipline_id = 2');
  try {
    const url = await submit('partial');
    await worker();
    const j = await get(url);
    assert.equal(j.status, 'PARTIAL');
    assert.equal(j.result.assigned, 26);
    assert.equal(
      j.result.items.find((i: { groupId: string }) => i.groupId === '4').reason,
      'NO_TEACHER_PERMISSION',
    );
    assert.equal(j.result.missing, 4);
    assert.equal(
      (await owner.query('SELECT count(*) FROM timetable.schedule_entry')).rows[0].count,
      '26',
    );
  } finally {
    await owner.query('INSERT INTO timetable.teacher_discipline VALUES (3, 2)');
  }
});

async function pinned() {
  const id = (
    await owner.query(`
      INSERT INTO
        timetable.schedule (group_id, term_id, author_id)
      SELECT
        1,
        1,
        account_id
      FROM
        timetable.user_account
      WHERE
        login = 'dispatcher'
      RETURNING
        schedule_id
    `)
  ).rows[0].schedule_id;
  await owner.query(
    `
      INSERT INTO
        timetable.schedule_entry (
          schedule_id,
          entry_no,
          load_id,
          teacher_id,
          room_id,
          slot_id,
          discipline_id,
          lesson_type,
          pinned,
          single_date,
          week_type
        )
      VALUES
        ($1, 1, 1, 1, 2, 1, 1, 'LECTURE', true, '2026-08-31', NULL)
    `,
    [id],
  );

  return { ...plan, sourceDraftIds: [id] };
}

test('T15. Отдельный процесс создаёт 30 назначений, сохраняет закрепление и исходную версию', async () => {
  const p = await pinned();
  const url = await submit('full', p);
  await worker();
  const j = await get(url);
  assert.equal(j.status, 'COMPLETED', JSON.stringify(j.result));
  assert.equal(j.progress, 100);
  assert.equal(j.stale, false);
  assert.equal(j.result.assigned, 30);
  assert.equal(j.result.draftIds.length, 4);
  assert.equal(await submit('full', p), url);
  const rows = (
    await owner.query(
      `
        SELECT
          schedule_id,
          load_id,
          pinned,
          single_date::text AS day,
          slot_id,
          teacher_id,
          room_id
        FROM
          timetable.schedule_entry
        WHERE
          schedule_id = ANY ($1::bigint[])
      `,
      [j.result.draftIds],
    )
  ).rows;
  assert.equal(rows.length, 30);
  assert.equal(rows.filter((r) => r.load_id === '1').length, 10);
  assert.deepEqual(
    rows.filter((r) => r.pinned),
    [
      {
        schedule_id: j.result.draftIds[0],
        load_id: '1',
        pinned: true,
        day: '2026-08-31',
        slot_id: 1,
        teacher_id: '1',
        room_id: '2',
      },
    ],
  );
  assert.equal(
    (
      await owner.query(
        'SELECT count(*) FROM timetable.schedule_entry WHERE schedule_id = $1',
        p.sourceDraftIds,
      )
    ).rows[0].count,
    '1',
  );
  for (const id of j.result.draftIds) {
    const view = await get('schedules/' + id + '?draftIds=' + j.result.draftIds.join(','));
    for (const entry of view.entries) {
      assert.deepEqual(entry.conflicts, []);
    }
  }
});

test('R09. Три независимых расчёта на наборе Б с запуском процесса и записью результата', async (t) => {
  const durations: number[] = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    const url = await submit('benchmark-' + i);
    await worker();
    const job = await get(url);
    durations.push(Math.round(performance.now() - start));
    assert.equal(job.status, 'COMPLETED');
    assert.equal(job.result.assigned, 30);
    assert.equal(job.result.draftIds.length, 4);
  }
  t.diagnostic('Время расчётов, мс · ' + durations.join(', '));
});

test('T21. Остановка активного задания и явное решение о сохранении', async () => {
  for (const action of ['save', 'discard']) {
    const url = await submit(action, await pinned());
    const c = await owner.connect();
    await c.query('BEGIN');
    await c.query('LOCK TABLE timetable.study_load IN ACCESS EXCLUSIVE MODE');
    const running = worker();
    try {
      for (let n = 0; n < 100 && (await get(url)).status === 'QUEUED'; n++) {
        await wait(20);
      }

      assert.equal((await call('POST', url + '/cancel', 200)).data.status, 'RUNNING');
    } finally {
      await c.query('ROLLBACK');
      c.release();
      await running;
    }

    const j = await get(url);
    assert.equal(j.status, 'CANCELLED');
    assert.equal(j.decisionRequired, true);
    assert.equal(j.result.assigned, 1);
    assert.equal(j.result.pending, undefined);
    assert.deepEqual(j.result.draftIds, []);
    const resolve = async () =>
      (await call('POST', url + '/resolve', 200, { action })).data.result.draftIds;
    const ids = await resolve();
    assert.equal(ids.length, action === 'save' ? 4 : 0);
    assert.deepEqual(await resolve(), ids);
  }
});

test('T21. Тайм-аут сохраняет лучший вариант и не объявляет план невозможным', async () => {
  const url = await submit('timeout', { ...(await pinned()), timeLimitMs: 1 });
  await worker();
  const j = await get(url);
  assert.equal(j.status, 'TIMED_OUT');
  assert(j.result.assigned >= 1);
  assert.equal(j.result.draftIds.length, 4);
});

test('Устаревший снимок не перезаписывает правки', async () => {
  const url = await submit('old');
  await owner.query('UPDATE timetable.study_load SET pair_count = pair_count WHERE load_id = 1');
  await worker();
  const j = await get(url);
  assert.equal(j.stale, true);
  assert.equal(j.result.code, 'STALE_INPUT');
  assert.deepEqual(j.result.draftIds, []);
});

test('Конфликт закреплений по дате останавливает расчёт до создания черновиков', async () => {
  const p = await pinned();
  await owner.query(
    `
      INSERT INTO
        timetable.schedule_entry (
          schedule_id,
          entry_no,
          load_id,
          teacher_id,
          room_id,
          slot_id,
          discipline_id,
          lesson_type,
          pinned,
          single_date,
          week_type
        )
      VALUES
        ($1, 2, 1, 1, 2, 1, 1, 'LECTURE', true, '2026-08-31', NULL)
    `,
    p.sourceDraftIds,
  );
  const url = await submit('pins', p);
  await worker();
  const j = await get(url);
  assert.equal(j.status, 'FAILED');
  assert.equal(j.result.code, 'PIN_CONFLICT');
  assert.equal(j.result.issues[0].date, '2026-08-31');
  assert.deepEqual(j.result.draftIds, []);
});

test('Прогресс доступен во время поиска, изменение данных помечает результат устаревшим', async () => {
  await owner.query('UPDATE timetable.study_load SET pair_count = 600 WHERE load_id = 1');
  try {
    const url = await submit('progress', { termId: '1', groupIds: ['1'], timeLimitMs: 1400 });
    const running = worker();
    try {
      let j = await get(url);
      for (let n = 0; n < 100 && !j.progress; n++) {
        await wait(15);
        j = await get(url);
      }

      assert.equal(j.status, 'RUNNING');
      assert(j.progress > 0 && j.progress < 100);
      assert(j.result.assigned > 0);
      await owner.query('UPDATE timetable.room SET capacity = capacity + 1 WHERE room_id = 1');
    } finally {
      await running;
    }

    const j = await get(url);
    assert.equal(j.status, 'TIMED_OUT');
    assert.equal(j.stale, true);
    assert.equal(j.result.draftIds.length, 1);
    assert(j.result.assigned > 0 && j.result.assigned <= 510);
  } finally {
    await owner.query('UPDATE timetable.study_load SET pair_count = 10 WHERE load_id = 1');
  }
});
