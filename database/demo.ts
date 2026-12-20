import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { generate, demoPlan } from './migrate.ts';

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
  demoPlan(secrets),
);
