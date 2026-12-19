import { spawnSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { generate, plan, read } from '../database/migrate.ts';

const secrets = generate();

function docker(args: string[], input?: string) {
  const result = spawnSync('docker', args, {
    input,
    encoding: 'utf8',
    timeout: 90_000,
    maxBuffer: 8_000_000,
  });
  if (result.status !== 0) {
    throw Error(result.error?.message ?? result.stderr.trim());
  }

  return result.stdout.trim();
}

let id: string | undefined;

try {
  id = docker([
    'run',
    '--rm',
    '-d',
    '--tmpfs',
    '/var/lib/postgresql/data',
    '-p',
    '127.0.0.1::5432',
    '-e',
    'POSTGRES_PASSWORD=' + secrets.DB_OWNER_PASSWORD,
    'postgres:16',
  ]);
  for (let attempt = 0; ; attempt++) {
    try {
      docker(['exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']);
      break;
    } catch (error) {
      if (attempt === 59) {
        throw error;
      }

      await wait(500);
    }
  }

  const psql = ['exec', '-i', id, 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres'];
  docker(psql, 'CREATE DATABASE schedule_app;');
  docker([...psql, '-d', 'schedule_app'], plan('b', secrets));
  for (const dataset of ['a', 'b'] as const) {
    const name = 'calendar_' + dataset;
    docker(psql, 'CREATE DATABASE ' + name + ';');
    docker([...psql, '-d', name], plan(dataset, secrets));
    if (dataset === 'b') {
      docker([...psql, '-d', name], read('tests/b.sql'));
    }
  }

  docker(psql, 'CREATE DATABASE planning_b;');
  docker([...psql, '-d', 'planning_b'], plan('b', secrets));
  docker(psql, 'CREATE DATABASE generation_b;');
  docker([...psql, '-d', 'generation_b'], plan('b', secrets));
  docker(psql, 'CREATE DATABASE publication_b;');
  docker([...psql, '-d', 'publication_b'], plan('b', secrets));
  const address = docker(['port', id, '5432/tcp']);
  const port = /^127\.0\.0\.1:(\d+)$/.exec(address)?.[1];
  if (!port) {
    throw Error('Не удалось определить порт изолированной тестовой БД');
  }

  const result = spawnSync(
    process.execPath,
    [
      '--test',
      '--test-concurrency=1',
      'tests/auth.integration.test.ts',
      'tests/calendar.integration.test.ts',
      'tests/planning.integration.test.ts',
      'tests/generation.integration.test.ts',
      'tests/publication.integration.test.ts',
    ],
    {
      stdio: 'inherit',
      timeout: 120_000,
      env: {
        ...process.env,
        TEST_DB_PORT: port,
        TEST_DB_OWNER_PASSWORD: secrets.DB_OWNER_PASSWORD!,
        TEST_DB_WORKER_PASSWORD: secrets.DB_WORKER_PASSWORD!,
        TEST_DB_API_PASSWORD: secrets.DB_API_PASSWORD!,
        TEST_ADMIN_PASSWORD: secrets.ADMIN_PASSWORD!,
        TEST_DISPATCHER_PASSWORD: secrets.DISPATCHER_PASSWORD!,
        TEST_TEACHER_PASSWORD: secrets.TEACHER_PASSWORD!,
        TEST_STUDENT_PASSWORD: secrets.STUDENT_PASSWORD!,
      },
    },
  );
  if (result.error) {
    console.error('Ошибка процесса интеграционных тестов: ' + result.error.message);
  }

  process.exitCode = result.status ?? 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Ошибка интеграционной проверки');
  process.exitCode = 1;
} finally {
  if (id) {
    docker(['rm', '-f', id]);
  }
}
