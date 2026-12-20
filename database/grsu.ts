import { syncGroups } from './groups.ts';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { read } from './migrate.ts';

type Event = {
  group: string;
  course: number;
  subgroup: string;
  title: string;
  date: string;
  start: string;
  end: string;
  staff: string;
  teachers: string[];
  room: string;
  sources: string[];
};

const prefixes = [
  ['лек.', 'LECTURE'],
  ['лаб.', 'LAB'],
  ['практ.зан.', 'PRACTICE'],
  ['сем.зан.', 'SEMINAR'],
  ['конс.', 'CONSULTATION'],
  ['Курсовой проект (защита)', 'DEFENSE'],
  ['Курсовая работа (защита)', 'DEFENSE'],
  ['Практическое занятие (факультатив)', 'PRACTICE'],
  ['Дополнительные образовательные услуги', 'EXTRA'],
] as const;

function classify(title: string) {
  const clean = title.replace(/ \[.*?\]$/, '');
  const exam = /^(Экзамен|Зачет|Дифференцированный зачет) \([^)]+\) (.+)$/.exec(clean);
  if (exam) {
    return { kind: exam[1] === 'Экзамен' ? 'EXAM' : 'CREDIT', subject: exam[2] };
  }
  for (const [prefix, kind] of prefixes) {
    if (clean.startsWith(prefix + ' ')) {
      return { kind, subject: clean.slice(prefix.length + 1) };
    }
  }
  if (clean === 'Информационный час' || clean === 'Курсы английского языка') {
    return { kind: clean === 'Информационный час' ? 'INFO' : 'EXTRA', subject: clean };
  }
  throw Error('Неизвестный вид занятия: ' + title);
}

function prepare(event: Event) {
  const address = event.room.match(/^ауд\. (.+?), (.+)$/);
  if (event.room && !address) {
    throw Error('Проверьте аудиторию: ' + event.room);
  }

  return {
    ...event,
    ...classify(event.title),
    audience: event.group,
    building: address?.[2] ?? 'Не указан',
    number: address?.[1]?.replace(/ \(.+\)$/, '') ?? 'Не указана',
    eventKey: JSON.stringify([event.date, event.start, event.end, event.title, event.room]),
  };
}

const target = process.argv[2];
if (!['main', 'demo'].includes(target ?? '') || process.argv[3] !== '--replace-seed') {
  throw Error('Укажите main или demo и флаг --replace-seed для замены учебного набора.');
}
const demo = target === 'demo';
const env = parseEnv(readFileSync(demo ? '.env.demo' : '.env.database', 'utf8'));
const snapshot = JSON.parse(readFileSync('.grsu/data/schedule.json', 'utf8'));
const events: Event[] = snapshot.events;
const prepared = events.map(prepare);
if (
  snapshot.start !== '2026-12-14' ||
  snapshot.end !== '2026-12-20' ||
  new Set(events.map((e) => e.group)).size !== 36 ||
  events.length !== 1086
) {
  throw Error('Снимок ФМиИ отличается от проверенного. Сверьте даты, группы и количество строк.');
}

const db = new pg.Client({
  host: '127.0.0.1',
  port: demo ? 55434 : 55433,
  database: process.argv.includes('--rehearsal') ? 'grsu_check_1214' : 'schedule_app',
  user: 'schedule_owner',
  password: env.DB_OWNER_PASSWORD!,
});

await db.connect();
try {
  await db.query('BEGIN');
  await db.query("SET LOCAL lock_timeout = '10s'");
  await db.query('SELECT pg_advisory_xact_lock(134, 16)');
  const before = await db.query(`
    SELECT (SELECT checksum FROM public.schema_history WHERE name = 'dataset') AS dataset,
           (SELECT count(*)::int FROM timetable.actual_lesson) AS lessons,
           (SELECT count(*)::int FROM timetable.schedule) AS versions,
           (SELECT count(*)::int FROM timetable.user_account) AS accounts
  `);
  const seed = before.rows[0];
  if (
    seed.accounts !== 4 ||
    seed.dataset !== (demo ? 'a' : 'b') ||
    seed.lessons !== (demo ? 2447 : 0) ||
    seed.versions !== (demo ? 6 : 0)
  ) {
    throw Error('База не соответствует исходному набору. Повторный импорт отменён.');
  }
  await db.query('CREATE TEMP TABLE incoming (item jsonb) ON COMMIT DROP');
  await db.query('INSERT INTO incoming SELECT * FROM jsonb_array_elements($1)', [
    JSON.stringify(prepared),
  ]);
  await db.query(read('grsu.sql'));
  await syncGroups(db);
  const check = await db.query(`
    SELECT (SELECT count(*)::int FROM timetable.actual_lesson) AS total,
      (SELECT count(*)::int FROM timetable.actual_lesson
       WHERE lesson_date BETWEEN '2026-12-14' AND '2026-12-20') AS week,
      (SELECT count(*)::int FROM timetable.teacher_lesson
       WHERE lesson_date BETWEEN '2026-12-14' AND '2026-12-20') AS teaching,
      (SELECT count(*)::int FROM timetable.user_account) AS accounts
  `);
  const counts = check.rows[0];
  if (
    counts.total !== events.length ||
    counts.week !== 604 ||
    counts.teaching !== 558 ||
    counts.accounts !== 4
  ) {
    throw Error('Не совпали итоги импорта: ' + JSON.stringify(counts));
  }
  await db.query('COMMIT');
  console.log(target, counts);
} catch (error) {
  await db.query('ROLLBACK');
  throw error;
} finally {
  await db.end();
}
