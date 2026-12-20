import ExcelJS from 'exceljs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createApi } from '../backend/src/api/app.ts';
import { Database } from '../backend/src/infrastructure/database.ts';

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
  if (database === 'calendar_b') {
    await owner.query(`
      INSERT INTO
        timetable.academic_term (academic_year, semester, starts_on, ends_on)
      VALUES
        ('2026/2027', 2, '2027-02-01', '2027-05-01')
    `);
  }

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

  async function login(login: string, role: string) {
    const r = await api.inject({
      method: 'POST',
      url: '/api/v1/session',
      headers: { origin },
      payload: { login, password: process.env['TEST_' + role + '_PASSWORD'] },
    });
    assert.equal(r.statusCode, 200);
    const cookie = String(r.headers['set-cookie']).split(';')[0]!;

    return async (
      path: string,
      expected = 200,
      method: 'GET' | 'POST' | 'DELETE' = 'GET',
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
      assert.equal(result.statusCode, expected, path + ' ' + result.body.slice(0, 200));
      if (result.headers['content-disposition']) {
        return result.rawPayload;
      }

      return result.body ? result.json() : null;
    };
  }

  return {
    owner,
    student: await login('student1', 'STUDENT'),
    teacher: await login('teacher1', 'TEACHER'),
    dispatcher: await login('dispatcher', 'DISPATCHER'),
    admin: await login('admin', 'ADMIN'),
  };
}

const a = await fixture('calendar_a');
const b = await fixture('calendar_b');
const term = 'from=2026-08-31&to=2026-12-26';
const day = 'from=2026-08-31&to=2026-08-31';
const week = 'from=2026-08-31&to=2026-09-05';
const mine = 'calendar?scope=mine&';

test('T29. Экспорт учитывает ревизию, права, границы периода и изменения', async () => {
  const query = 'calendar/export?scope=mine&';
  const revision = (await a.student(mine + week)).revision;
  const file = (range: string) => query + range + '&revision=' + revision;
  const read = async (range: string) => {
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(await a.student(file(range) + '&format=xlsx'));

    return book;
  };
  const book = await read(week);
  const active = book.getWorksheet('Занятия')!;
  assert.equal(active.rowCount, 28);
  assert.equal(active.getCell('A5').value instanceof Date, true);
  assert.equal(active.getCell('C5').numFmt, 'hh:mm');
  assert.equal(active.getCell('E5').value, 'Базы данных');
  assert.equal(book.getWorksheet('Изменения')!.rowCount, 6);
  assert(!JSON.stringify(book.model).includes('Разовая замена'));
  const first = await read(day);
  assert.equal(first.worksheets[0]!.rowCount, 7);
  assert.equal(first.worksheets[1]!.rowCount, 6);
  assert.equal((await read('from=2026-09-01&to=2026-09-01')).worksheets[0]!.rowCount, 9);
  const cancel = await read('from=2026-09-07&to=2026-09-07');
  assert.equal(cancel.worksheets[1]!.getCell('A5').value, 'Отмена');
  assert.equal(cancel.worksheets[1]!.getCell('L5').value, null);
  assert.equal((await read(day + '&q=19')).worksheets[0]!.rowCount, 5);
  const pdf = await a.student(file(week) + '&format=pdf');
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: new Uint8Array(pdf) });
  try {
    const doc = await task.promise;
    const counts = new Map<string, number>();
    let date = '';
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      for (const item of content.items) {
        if (!('str' in item)) continue;
        const text = item.str.trim();
        assert.doesNotMatch(text, /Заседание кафедры|Разовая замена/);
        if (/^\d{2}\.\d{2}\.2026/.test(text)) date = text.slice(0, 10);
        if (/^\d+ пара$/.test(text)) counts.set(date, (counts.get(date) ?? 0) + 1);
      }
    }
    assert.deepEqual([...counts.values()], [3, 5, 4, 4, 4, 4]);
    assert.equal(counts.get('31.08.2026'), 3);
    assert.equal(counts.get('01.09.2026'), 5);
  } finally {
    await task.destroy();
  }
  await a.student(query + week + '&format=pdf&revision=999999', 409);
  await a.student(query + week + '&format=pdf', 400);
  await b.student('calendar/export?scope=group&groupId=4&' + week + '&format=xlsx&revision=1', 404);
  await b.student(
    query +
      'from=2027-02-01&to=2027-05-01&format=pdf&revision=' +
      (await b.student(mine + 'from=2027-02-01&to=2027-05-01')).revision,
    409,
  );
});

test('T05, T06, T13. А — день, неделя, семестр, карточка переноса и отмена', async () => {
  const first = await a.student(mine + day);
  assert.deepEqual(
    first.lessons.map((l: { lessonNo: number }) => l.lessonNo),
    [1, 3, 4],
  );
  assert.equal(first.lessons[0].teacherId, '19');
  assert.equal(first.lessons[0].startTime, '08:00');
  const moved = first.changes.find((c: { moved: boolean }) => c.moved);
  assert.equal(moved.current.date, '2026-09-01');
  assert.equal(moved.current.lessonNo, 5);
  assert.equal(moved.matchesCurrent, false);
  const next = await a.student(mine + 'from=2026-09-01&to=2026-09-01');
  assert.equal(next.activeCount, 5);
  assert.equal(next.lessons[4].id, moved.id);
  const card = await a.student('calendar/lessons/' + moved.id);
  assert.equal(card.original.date, '2026-08-31');
  assert.equal(card.original.slotId, 2);
  assert.equal(card.current.slotId, 5);
  assert.equal((await a.student(mine + week)).activeCount, 24);
  assert.equal((await a.student(mine + term)).activeCount, 407);
  const cancelled = await a.student(mine + 'from=2026-09-07&to=2026-09-07');
  assert.equal(cancelled.activeCount, 3);
  assert.equal(cancelled.changes[0].current, null);
  const room = await a.student('calendar?scope=room&roomId=1&from=2026-09-07&to=2026-09-07');
  assert(!room.lessons.some((l: { slotId: number }) => l.slotId === 1));
  assert.equal(room.changes[0].cancelled, true);
});

test('А — замена и фактическая нагрузка без раскрытия причин', async () => {
  const former = await a.teacher(mine + day);
  assert(
    former.changes.some(
      (c: { replaced: boolean; matchesCurrent: boolean }) => c.replaced && !c.matchesCurrent,
    ),
  );
  const replacement = await a.dispatcher('calendar?scope=teacher&teacherId=19&' + day);
  assert.equal(replacement.activeCount, 1);
  assert.equal((await a.dispatcher('teachers/19/workload?' + day)).total, 1);
  assert.equal(
    (await a.teacher('me/workload?' + week)).total,
    (await a.teacher(mine + week)).activeCount,
  );
  assert(!JSON.stringify(replacement).includes('Разовая замена'));
  await a.student('me/workload?' + day, 403);
  await a.teacher('teachers/19/workload?' + day, 403);
  await a.admin('teachers/19/workload?' + day, 403);
});

test('T07, T08. Б — публикация, параллельные подгруппы и фильтры', async () => {
  assert.equal(
    (await b.student(mine + 'from=2027-02-01&to=2027-02-06')).publicationState,
    'UNPUBLISHED',
  );
  const personal = await b.student(mine + term);
  assert.equal(personal.activeCount, 18);
  assert.equal(personal.publicationState, 'PUBLISHED');
  assert(!personal.lessons.some((l: { groupId: string }) => l.groupId === '3'));
  const all = await b.student('calendar?scope=group&groupId=1&' + term);
  assert.equal(all.activeCount, 26);
  assert.equal((await b.admin('calendar?scope=group&groupId=2&' + term)).activeCount, 18);
  assert.equal(
    (
      await b.student(
        'calendar?scope=group&groupId=1&teacherId=2&roomId=4&buildingId=1&q=Базы&' + term,
      )
    ).activeCount,
    8,
  );
  assert.equal((await b.student(mine + term + '&buildingId=2')).activeCount, 0);
  assert.equal(
    (await b.student(mine + 'from=2026-09-06&to=2026-09-06')).publicationState,
    'PUBLISHED',
  );
  await b.student('calendar?scope=group&groupId=4&' + term, 404);
  await b.student(mine + term + '&groupId=3', 400);
  await b.student(mine + 'from=2026-09-06&to=2026-09-01', 422);
  await b.student(mine + 'from=2026-09-01&to=2027-01-01', 422);
  await b.student('calendar/lessons/999999', 404);
  await b.admin(mine + term, 403);
});

test('Факультет и курс ограничивают группы, календарь и экспорт', async () => {
  const faculties = await a.dispatcher('lookups/faculties');
  assert.equal(faculties.items.length, 13);
  assert.equal(
    faculties.items.find((row: { id: string }) => row.id === '3').label,
    'Факультет математики и информатики',
  );
  const groups = await a.dispatcher('lookups/groups?facultyId=3&course=2');
  assert.equal(groups.items.length, 6);
  assert.equal((await a.dispatcher('lookups/groups?facultyId=3&course=1')).items.length, 0);
  assert.equal((await a.student('lookups/groups?facultyId=3&course=2')).items.length, 1);
  const selection = 'scope=group&groupId=1&facultyId=3&course=2&' + week;
  const data = await a.dispatcher('calendar?' + selection);
  assert.equal(data.activeCount, 24);
  assert.match(data.description, /Факультет математики и информатики · 2 курс/);
  const empty = selection.replace('facultyId=3', 'facultyId=10');
  assert.equal((await a.dispatcher('calendar?' + empty)).activeCount, 0);
  await a.dispatcher(
    'calendar/export?' + empty + '&revision=' + data.revision + '&format=pdf',
    409,
  );
  await a.dispatcher('calendar?' + selection.replace('course=2', 'course=7'), 400);
});

test('Справочники фильтров скрывают контакты и чужие группы', async () => {
  assert.equal((await b.student('lookups/groups')).items.length, 2);
  for (const resource of ['teachers', 'buildings', 'rooms', 'time-slots', 'terms', 'disciplines']) {
    const values = await b.student('lookups/' + resource + '?limit=1');
    assert.equal(values.items.length, 1);
    assert.equal(typeof values.items[0].id, 'string');
    assert(!JSON.stringify(values).includes('email'));
  }

  assert.equal((await b.student('lookups/rooms?q=201')).items.length, 2);
});

test('T04, T10. Ограничения преподавателя, конфликт, владелец, версия и приватность', async () => {
  const url = 'me/blocks';
  const data = { date: '2026-09-03', slotId: 3, reason: 'Личная причина' };
  await b.teacher(url, 409, 'POST', { date: '2026-08-31', slotId: 1 });
  await b.teacher(url, 422, 'POST', { date: '2026-09-06', slotId: 1 });
  await b.teacher(url, 400, 'POST', { ...data, teacherId: '2' });
  await b.student(url, 403, 'POST', data);
  const added = await b.teacher(url, 201, 'POST', data);
  await b.teacher(url, 409, 'POST', data);
  const own = (await b.teacher(url + '?' + week)).items.find(
    (x: { id: string }) => x.id === added.id,
  );
  assert.equal(own.reason, data.reason);
  const view = await b.dispatcher('teachers/1/blocks?' + week);
  assert.equal(view.items.length, 2);
  assert(!JSON.stringify(view).includes('reason'));
  const availability = await b.dispatcher(
    'availability/teachers?date=2026-09-03&slotId=3&disciplineId=1',
  );
  assert.deepEqual(availability.items.map((r: { status: string }) => r.status).sort(), [
    'AVAILABLE',
    'BLOCKED',
  ]);
  assert(!JSON.stringify(availability).includes(data.reason));
  const other = await b.owner.query(
    `
      INSERT INTO
        timetable.teacher_block (teacher_id, slot_id, block_date)
      VALUES
        (2, 3, '2026-09-03')
      RETURNING
        block_id
    `,
  );
  await b.teacher(url + '/' + other.rows[0].block_id, 404, 'DELETE', undefined, own.etag);
  await b.teacher(url + '/' + own.id, 428, 'DELETE');
  await b.teacher(url + '/' + own.id, 412, 'DELETE', undefined, '"old"');
  await b.teacher(url + '/' + own.id, 204, 'DELETE', undefined, own.etag);
  assert.equal((await b.teacher(url + '?' + week)).items.length, 1);
});

test('T10. После замены преподавателя меняется нагрузка и освобождается пара', async () => {
  const block = { date: '2026-09-07', slotId: 1 };
  const range = 'from=2026-09-07&to=2026-09-07';
  await b.teacher('me/blocks', 409, 'POST', block);
  assert.equal((await b.teacher('me/workload?' + range)).total, 1);
  await b.owner.query(`BEGIN;
    SELECT set_config('app.actor_id',(SELECT account_id::text FROM timetable.user_account WHERE role='DISPATCHER'),true);
    INSERT INTO timetable.schedule_change(schedule_id,entry_no,lesson_date,new_teacher_id)
      VALUES (1,2,'2026-09-07',2);
    COMMIT;`);
  assert.equal((await b.teacher('me/workload?' + range)).total, 0);
  assert.equal((await b.dispatcher('teachers/2/workload?' + range)).total, 1);
  await b.teacher('me/blocks', 201, 'POST', block);
});
