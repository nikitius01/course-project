import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { generate, plan, type Dataset, type Secrets } from './migrate.ts';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));

const dataset = (process.argv[2] ?? 'b') as Dataset;
const env = '.env.database';

if (!existsSync(env)) {
  writeFileSync(
    env,
    Object.entries(generate())
      .map(([k, v]) => k + '=' + v)
      .join('\n') + '\n',
    { flag: 'wx', mode: 0o600 },
  );
}

const secrets: Secrets = Object.fromEntries(
  readFileSync(env, 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((x) => x.split('=')),
);

const input = plan(dataset, secrets);

function compose(args: string[], sql?: string) {
  const child = spawnSync('docker', ['compose', '--env-file', env, ...args], {
    env: { ...process.env, ...secrets },
    input: sql,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (child.status !== 0) {
    process.exit(child.status ?? 1);
  }
}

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
  input + 'SELECT name, applied_at FROM public.schema_history ORDER BY name;',
);

console.log('schedule_app, 127.0.0.1:55433, набор ' + dataset);
