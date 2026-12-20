import { spawnSync, spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { strict as assert } from 'node:assert';
import { demoPlan, generate, plan, read, files, hash } from './migrate.ts';

const secrets = generate();
const plans = { a: plan('a', secrets), b: plan('b', secrets), empty: plan('empty', secrets) };

for (const [dataset, sql] of Object.entries(plans)) {
  const tables = [...sql.matchAll(/^CREATE TABLE (?:IF NOT EXISTS )?([a-z_.]+)/gm)].map(
    (m) => m[1],
  );
  assert.equal(tables.length, 27);
  assert.equal(new Set(tables).size, 27);
  for (const name of [
    'faculty',
    'lesson_occurrence',
    'lesson_reservation',
    'generation_job',
    'user_session',
    'operation_request',
    'audit_event',
    'schedule_load_snapshot',
    'calendar_revision',
    'public.schema_history',
  ]) {
    assert(tables.includes(name), name);
  }

  assert.equal(sql.match(/^\\if :apply/gm)?.length, files.length);
  assert.equal(sql.match(/\$argon2id\$/g)?.length ?? 0, dataset === 'empty' ? 0 : 4);
  assert(!sql.includes('@ADMIN_HASH@'));
  assert(!sql.includes('electronic_schedule'));
}

console.log('Проверена сборка миграций A, B и пустой базы.');

function docker(args: string[], input?: string) {
  const r = spawnSync('docker', args, {
    input,
    encoding: 'utf8',
    timeout: 90000,
    maxBuffer: 8_000_000,
  });
  if (r.status !== 0) {
    throw Error(r.error?.message ?? r.stderr.trim());
  }

  return r.stdout.trim();
}

async function check() {
  docker(['image', 'inspect', 'postgres:16', '--format', '{{.Id}}']);
  const id = docker([
    'run',
    '--rm',
    '-d',
    '--network',
    'none',
    '--tmpfs',
    '/var/lib/postgresql/data',
    '-e',
    'POSTGRES_PASSWORD=' + secrets.DB_OWNER_PASSWORD,
    'postgres:16',
  ]);
  const cmd = (db: string) => [
    'exec',
    '-i',
    id,
    'psql',
    '-X',
    '-qAt',
    '-U',
    'postgres',
    '-d',
    db,
    '-v',
    'ON_ERROR_STOP=1',
  ];
  const query = (db: string, sql: string) => docker(cmd(db), sql);
  try {
    for (let i = 0; ; i++) {
      try {
        docker(['exec', id, 'pg_isready', '-U', 'postgres', '-h', '127.0.0.1']);
        break;
      } catch (e) {
        if (i === 59) {
          throw e;
        }

        await wait(1000);
      }
    }

    for (const dataset of ['empty', 'a', 'b'] as const) {
      const db = 'test_' + dataset;
      query('postgres', 'CREATE DATABASE ' + db + ';');
      // Проверяем обновление с миграций 001–008 и повторное применение всего набора.
      const upgrade = '009_faculties.sql';
      const source = read('migrations/' + upgrade);
      const legacy = plans[dataset]
        .replace(source, '')
        .replace(
          `INSERT INTO public.schema_history(name,checksum) VALUES ('${upgrade}','${hash(source)}');`,
          '',
        );
      query(db, legacy);
      assert.equal(query(db, 'SELECT count(*) FROM public.schema_history;'), String(files.length));
      const counts = () =>
        query(
          db,
          `
            SELECT
              jsonb_build_array(
                (
                  SELECT
                    count(*)
                  FROM
                    timetable.user_account
                ),
                (
                  SELECT
                    count(*)
                  FROM
                    timetable.schedule_entry
                ),
                (
                  SELECT
                    count(*)
                  FROM
                    timetable.lesson_occurrence
                )
              );
          `,
        );
      const before = counts();
      query(db, plans[dataset]);
      assert.equal(counts(), before, 'Upgrade must preserve accounts, entries and occurrences');
      query(db, plans[dataset]);
      assert.throws(() => query(db, plans[dataset === 'b' ? 'a' : 'b']), /DATASET_MISMATCH/);
      assert.throws(
        () =>
          query(
            db,
            `BEGIN;
        UPDATE public.schema_history SET checksum=repeat('0',64) WHERE name='001_base.sql';
        ` + plans[dataset],
          ),
        /Changed migration: 001_base.sql/,
      );
      assert.equal(
        query(db, 'SELECT count(*) FROM public.schema_history;'),
        String(files.length + 1),
      );
      console.log(query(db, read('tests/schema.sql')));
      for (const [role, key] of [
        ['timetable_api', 'DB_API_PASSWORD'],
        ['timetable_worker', 'DB_WORKER_PASSWORD'],
      ] as const) {
        assert.equal(
          docker([
            'exec',
            '-e',
            'PGPASSWORD=' + secrets[key],
            id,
            'psql',
            '-X',
            '-qAt',
            '-h',
            '127.0.0.1',
            '-U',
            role,
            '-d',
            db,
            '-c',
            'SELECT current_user;',
          ]),
          role,
        );
      }

      if (dataset !== 'empty') {
        const report = query(db, read('tests/' + dataset + '.sql'));
        if (dataset === 'b') {
          console.log(
            query(db, read('tests/integrity.sql'))
              .split('\n')
              .filter((l) => l.startsWith('integrity:'))
              .join('\n'),
          );
        }
        if (dataset === 'a') {
          console.log(
            report
              .split('\n')
              .filter((l) => l.includes('Scan') || l.includes('Execution Time'))
              .join('\n'),
          );
        }
      }

      console.log(
        dataset +
          ': обновление 001–008 → 009, повторный запуск, защита набора/контрольных сумм и вход технических ролей OK',
      );
    }
    query('postgres', 'CREATE DATABASE test_demo;');
    const demo = demoPlan(secrets);
    const summary = `
      SELECT count(*), count(DISTINCT faculty_id),
        (SELECT count(*) FROM timetable.actual_lesson),
        (SELECT count(*) FROM timetable.actual_lesson WHERE lesson_date BETWEEN '2026-12-14' AND '2026-12-20'),
        (SELECT count(*) FROM timetable.teacher_lesson WHERE lesson_date BETWEEN '2026-12-14' AND '2026-12-20'),
        (SELECT count(*) FROM timetable.user_account WHERE NOT must_change_password)
      FROM timetable.academic_group;
    `;
    query('test_demo', demo);
    assert.equal(query('test_demo', summary), '417|13|1086|604|558|4');
    query(
      'test_demo',
      "UPDATE timetable.academic_group SET specialty='Проверка' WHERE name='СДП-КБ-251';",
    );
    query('test_demo', demo);
    assert.equal(query('test_demo', summary), '417|13|1086|604|558|4');
    assert.equal(
      query('test_demo', "SELECT specialty FROM timetable.academic_group WHERE name='СДП-КБ-251';"),
      'Проверка',
    );
    query('test_a', demo);
    assert.equal(query('test_a', 'SELECT count(*) FROM timetable.actual_lesson;'), '2447');
    console.log(
      'Демо: 417 групп, 13 факультетов, 1086 занятий. Повторный запуск и прежний набор А проверены.',
    );
    // Оба изменения администраторов используют ту же блокировку, что и изменения профиля.
    query(
      'test_b',
      `SET search_path=timetable,pg_catalog;
      WITH p AS (INSERT INTO person(full_name) VALUES('Второй администратор') RETURNING person_id)
      INSERT INTO administrator SELECT person_id,3 FROM p;
      INSERT INTO user_account(person_id,login,password_hash,role)
      SELECT p.person_id,'admin2',a.password_hash,'ADMIN' FROM administrator p
      CROSS JOIN user_account a WHERE a.role='ADMIN' AND p.person_id<>a.person_id;`,
    );

    async function deactivate(login: string) {
      return new Promise<{ status: number | null; error: string }>((resolve, reject) => {
        const child = spawn('docker', cmd('test_b'));
        let error = '';
        child.on('error', reject);
        child.stderr.on('data', (x) => (error += String(x)));
        child.stdout.resume();
        child.on('close', (status) => resolve({ status, error }));
        assert(['admin', 'admin2'].includes(login));
        child.stdin.end(`BEGIN; SET LOCAL search_path=timetable,pg_catalog;
          SET LOCAL ROLE timetable_api;
          UPDATE user_account SET is_active=false WHERE login='${login}';
          SELECT pg_sleep(0.3); COMMIT;`);
      });
    }

    const admins = await Promise.all([deactivate('admin'), deactivate('admin2')]);
    assert.equal(admins.filter((r) => r.status === 0).length, 1, JSON.stringify(admins));
    assert(
      admins.some((r) => r.error.includes('LAST_ADMIN_REQUIRED')),
      JSON.stringify(admins),
    );
    assert.equal(
      query(
        'test_b',
        `
          SELECT
            count(*)
          FROM
            timetable.user_account
          WHERE
            role = 'ADMIN'
            AND is_active;
        `,
      ),
      '1',
    );
    console.log('Два сеанса отключают администраторов: один администратор остаётся активным. OK');

    // Два сеанса пытаются перенести разные занятия на одну свободную пару.
    function move(version: number) {
      return new Promise<{ status: number | null; error: string }>((resolve, reject) => {
        const child = spawn('docker', cmd('test_b'));
        let error = '';
        child.on('error', reject);
        child.stderr.on('data', (x) => (error += String(x)));
        child.stdout.resume();
        child.on('close', (status) => resolve({ status, error }));
        child.stdin.end(`BEGIN;
          SET LOCAL search_path=timetable,pg_catalog;
          SELECT set_config('app.actor_id',(SELECT account_id::text FROM user_account WHERE role='DISPATCHER'),true);
          INSERT INTO schedule_change(schedule_id,entry_no,lesson_date,new_date,new_slot_id,new_room_id)
          VALUES (${version},1,'2026-09-08','2026-09-10',3,5);
          SELECT pg_sleep(0.3);
          COMMIT;`);
      });
    }

    const results = await Promise.all([move(2), move(3)]);
    assert.equal(results.filter((r) => r.status === 0).length, 1, JSON.stringify(results));
    assert(
      results.some((r) => r.error.includes('lesson_reservation_pkey')),
      JSON.stringify(results),
    );
    assert.equal(query('test_b', 'SELECT count(*) FROM timetable.schedule_change;'), '1');
    console.log('Два сеанса, одна аудитория: зафиксирован один перенос. OK');
  } finally {
    docker(['rm', '-f', id]);
  }
}

if (!process.argv.includes('--files-only')) {
  try {
    await check();
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
}
