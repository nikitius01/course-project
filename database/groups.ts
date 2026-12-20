import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { read } from './migrate.ts';

type Faculty = { id: string; name: string; courses: Record<string, string[]> };

export async function syncGroups(db: pg.Client) {
  const faculties: Faculty[] = JSON.parse(read('grsu-groups.json'));
  // Курс берём из выбранного пункта формы ГрГУ. Цифры в названии не всегда совпадают с ним.
  const groups = faculties.flatMap((f) =>
    Object.entries(f.courses).flatMap(([course, names]) =>
      names.map((name) => ({ name, course, faculty_id: f.id })),
    ),
  );
  if (!groups.length || new Set(groups.map((g) => g.name)).size !== groups.length) {
    throw Error('Список групп пуст или содержит дубликаты.');
  }
  await db.query('SELECT pg_advisory_xact_lock(134, 16)');
  await db.query(
    `
    INSERT INTO timetable.academic_group (name, course, faculty_id, specialty)
    SELECT name, course, faculty_id, split_part(name, '-', 2)
    FROM jsonb_to_recordset($1) AS g(name text, course smallint, faculty_id bigint)
    ORDER BY faculty_id, course, name
    ON CONFLICT (name) DO UPDATE
    SET course = excluded.course, faculty_id = excluded.faculty_id
    WHERE (academic_group.course, academic_group.faculty_id)
      IS DISTINCT FROM (excluded.course, excluded.faculty_id)
  `,
    [JSON.stringify(groups)],
  );
  return groups.length;
}

if (import.meta.main) {
  const target = process.argv[2];
  if (target !== 'main' && target !== 'demo') {
    throw Error('Укажите main или demo.');
  }
  const demo = target === 'demo';
  const env = parseEnv(readFileSync(demo ? '.env.demo' : '.env.database', 'utf8'));
  const db = new pg.Client({
    host: '127.0.0.1',
    port: demo ? 55434 : 55433,
    user: 'schedule_owner',
    database: 'schedule_app',
    password: env.DB_OWNER_PASSWORD!,
  });
  await db.connect();
  try {
    await db.query('BEGIN');
    const count = await syncGroups(db);
    await db.query('COMMIT');
    console.log(target, '· групп ГрГУ', count);
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    await db.end();
  }
}
