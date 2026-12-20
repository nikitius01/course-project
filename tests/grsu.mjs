import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { Database } from '../backend/src/infrastructure/database.ts';
import { calendar } from '../backend/src/infrastructure/calendar.ts';

const snapshot = JSON.parse(readFileSync('.grsu/data/schedule.json', 'utf8'));
const period = { from: '2026-08-31', to: '2027-02-20' };
const profile = { role: 'DISPATCHER' };
const input = snapshot.events;

function compare(actual, expected) {
  const keys = actual.map((r) =>
    [r.date, r.startTime, r.endTime, r.sourceTitle, r.sourceRoom].join('|'),
  );
  assert.deepEqual(keys.sort(), expected.sort());
}

for (const demo of [false, true]) {
  const env = parseEnv(readFileSync(demo ? '.env.demo' : '.env.database', 'utf8'));
  const db = new Database({
    host: '127.0.0.1',
    port: demo ? 55434 : 55433,
    user: 'timetable_api',
    password: env.DB_API_PASSWORD,
    database: process.argv.includes('--rehearsal') ? 'grsu_check_1214' : 'schedule_app',
    max: 2,
  });
  try {
    const directory = JSON.parse(readFileSync('database/grsu-groups.json', 'utf8'));
    const expectedGroups = directory.flatMap((f) =>
      Object.entries(f.courses).flatMap(([course, names]) =>
        names.map((name) => [f.id, f.name, course, name].join('|')),
      ),
    );
    const actualGroups = await db.query(`
      SELECT faculty_id, f.name AS faculty, course, g.name
      FROM timetable.academic_group g JOIN timetable.faculty f USING (faculty_id)
    `);
    const labels = new Set(
      actualGroups.rows.map((g) => [g.faculty_id, g.faculty, g.course, g.name].join('|')),
    );
    for (const key of expectedGroups) {
      assert(labels.has(key), key);
    }
    console.log('Сверены факультеты и курсы для групп ГрГУ', expectedGroups.length);
    const groups = await db.query(
      'SELECT group_id, name FROM timetable.academic_group WHERE faculty_id = 3',
    );
    assert.equal(groups.rowCount, 36);
    const eventKey = (e) => [e.date, e.start, e.end, e.title, e.room].join('|');
    for (const g of groups.rows) {
      const result = await calendar(db, profile, {
        ...period,
        scope: 'group',
        groupId: g.group_id,
      });
      const expected = input.filter((e) => e.group === g.name);
      compare(result.lessons, expected.map(eventKey));
      assert.deepEqual(
        result.lessons.map((e) => [e.sourceTitle, e.subgroup, e.teacher].join('|')).sort(),
        expected.map((e) => [e.title, e.subgroup, e.staff].join('|')).sort(),
      );
    }
    const teachers = await db.query(
      'SELECT person_id,full_name FROM timetable.teacher JOIN timetable.person USING(person_id)',
    );
    let weekly = 0;
    let count = 0;
    for (const t of teachers.rows) {
      const expected = input.filter((e) => e.teachers.includes(t.full_name));
      if (!expected.length) continue;
      count++;
      const result = await calendar(db, profile, {
        ...period,
        scope: 'teacher',
        teacherId: t.person_id,
      });
      compare(result.lessons, [...new Set(expected.map(eventKey))]);
      weekly += result.lessons.filter(
        (e) => e.date >= snapshot.start && e.date <= snapshot.end,
      ).length;
    }
    assert.equal(count, 110);
    assert.equal(weekly, 558);
    const issues = await db.query(
      'SELECT FROM timetable.load_balance WHERE excess > 0 OR missing > 0',
    );
    assert.equal(issues.rowCount, 0);
    console.log(
      demo ? 'demo' : 'main',
      groups.rowCount,
      'групп,',
      count,
      'преподавателей,',
      weekly,
      'записей преподавателей за неделю. Даты, время, аудитории, подгруппы и состав комиссий сверены.',
    );
  } finally {
    await db.close();
  }
}
