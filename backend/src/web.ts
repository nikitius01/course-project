import { registerAssets } from './api/assets.ts';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { spawn } from 'node:child_process';
import { createApi } from './api/app.ts';
import { Database } from './infrastructure/database.ts';
import { loadConfig } from './infrastructure/config.ts';

const demo = process.argv.includes('--demo');
const keys = parseEnv(readFileSync(demo ? '.env.demo' : '.env.database', 'utf8'));

if (!keys.DB_API_PASSWORD || !keys.DB_WORKER_PASSWORD) {
  throw Error('Нет ключей технических ролей.');
}

const origin = 'http://127.0.0.1:5173';

const env = {
  PGHOST: '127.0.0.1',
  PGPORT: demo ? '55434' : '55433',
  PGPASSWORD: keys.DB_API_PASSWORD,
  WORKER_PASSWORD: keys.DB_WORKER_PASSWORD,
  APP_ORIGIN: origin,
  PORT: '5173',
  LOGIN_RATE_LIMIT: demo ? '80' : '10',
};

const config = loadConfig(env);
const database = new Database(config.database);

await database.query('SELECT 1');

const api = createApi({ database, config });

registerAssets(api, demo);

const publicRoute = { config: { public: true } };

if (demo) {
  // Быстрый вход по роли доступен только на локальном демонстрационном наборе.
  const roles = new Map([
    ['admin', 'ADMIN'],
    ['student1', 'STUDENT'],
    ['teacher1', 'TEACHER'],
    ['dispatcher', 'DISPATCHER'],
  ]);

  api.post<{ Params: { login: string } }>('/demo/:login', publicRoute, async (req, reply) => {
    const login = req.params.login,
      role = roles.get(login);
    if (!role || req.headers.host !== '127.0.0.1:5173') {
      return reply.code(403).send({ code: 'FORBIDDEN' });
    }

    const result = await api.inject({
      method: 'POST',
      url: '/api/v1/session',
      headers: { origin },
      payload: { login, password: keys[role + '_PASSWORD'] },
    });
    if (result.headers['set-cookie']) {
      reply.header('set-cookie', result.headers['set-cookie']);
    }

    return reply.code(result.statusCode).send(result.json());
  });
}

await api.listen({ host: '127.0.0.1', port: 5173 });

const worker = spawn(process.execPath, ['backend/src/worker/main.ts'], {
  env: {
    PGHOST: env.PGHOST,
    PGPORT: env.PGPORT,
    WORKER_PASSWORD: env.WORKER_PASSWORD,
    PATH: process.env.PATH,
  },
  stdio: 'inherit',
});

console.log((demo ? 'Демо' : 'Расписание') + ' · ' + origin + ' · PostgreSQL ' + env.PGPORT);

let closing = false;

async function stop() {
  if (closing) {
    return;
  }

  closing = true;
  worker.kill('SIGTERM');
  await api.close();
}

worker.once('exit', () => {
  if (!closing) {
    console.error('Рабочий процесс завершился');
    process.exitCode = 1;
    void stop();
  }
});

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
