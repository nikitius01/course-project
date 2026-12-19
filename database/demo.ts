import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { generate, plan } from './migrate.ts';

const file = '.env.demo';

if (!existsSync(file)) {
  writeFileSync(
    file,
    Object.entries(generate())
      .map(([k, v]) => k + '=' + v)
      .join('\n') + '\n',
    { mode: 0o600, flag: 'wx' },
  );
}

const secrets = parseEnv(readFileSync(file, 'utf8')) as Record<string, string>;

const compose = (args: string[], input?: string) => {
  const r = spawnSync('docker', ['compose', '-p', 'timetable-demo', '--env-file', file, ...args], {
    env: { ...process.env, ...secrets, COURSE_DB_PORT: '55434' },
    input,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (r.status !== 0) {
    throw Error('Проверьте Docker Desktop и порт 55434');
  }
};

compose(['up', '-d', '--wait', 'db']);

const sql = plan('a', secrets).replace(
  /COMMIT;\s*$/,
  () => `
-- Эта метка создаётся только в отдельной демонстрационной базе.
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM public.schema_history WHERE name='demo') THEN
   UPDATE timetable.user_account SET must_change_password=false
    WHERE login IN ('teacher1','admin','student1','dispatcher');
   INSERT INTO public.schema_history(name,checksum) VALUES ('demo','local-preview');
 END IF;
END $$;
COMMIT;`,
);

compose(
  [
    'exec',
    '-T',
    'db',
    'psql',
    '-X',
    '-q',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    'schedule_owner',
    '-d',
    'schedule_app',
  ],
  sql,
);
