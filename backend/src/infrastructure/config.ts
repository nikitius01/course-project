import { existsSync, readFileSync } from 'node:fs';

export type Config = {
  host: string;
  port: number;
  origin: string;
  secureCookie: boolean;
  sessionTtlSeconds: number;
  loginLimit: number;
  loginWindowMs: number;
  database: {
    host: string;
    port: number;
    database: string;
    user: string;
    password: string;
    max: number;
  };
};

function integer(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number) {
  const raw = env[key];
  if (raw !== undefined && !/^\d+$/.test(raw)) {
    throw Error('Некорректная настройка ' + key);
  }

  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw Error('Некорректная настройка ' + key);
  }

  return value;
}

export function workerConfig(env: NodeJS.ProcessEnv = process.env): Config['database'] {
  const file = new URL('../../../.env.database', import.meta.url);
  const local = env.NODE_ENV !== 'production' && existsSync(file);
  const password =
    env.WORKER_PASSWORD ||
    (local
      ? readFileSync(file, 'utf8').match(/^DB_WORKER_PASSWORD=([a-f0-9]{40})\r?$/m)?.[1]
      : undefined);
  if (!password) {
    throw Error('Задайте WORKER_PASSWORD или запустите npm run db:up.');
  }
  if (env.PGDATABASE && env.PGDATABASE !== 'schedule_app') {
    throw Error('PGDATABASE должен быть schedule_app');
  }

  return {
    host: env.PGHOST ?? '127.0.0.1',
    port: integer(env, 'PGPORT', 55433, 1, 65535),
    database: 'schedule_app',
    user: 'timetable_worker',
    password,
    max: 3,
  };
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  secretFile = new URL('../../../.env.database', import.meta.url),
): Config {
  if (env.NODE_ENV && !['development', 'test', 'production'].includes(env.NODE_ENV)) {
    throw Error('Некорректная настройка NODE_ENV');
  }

  const production = env.NODE_ENV === 'production';
  const port = integer(env, 'PORT', 3000, 1, 65535);
  let origin: URL;
  try {
    origin = new URL(env.APP_ORIGIN ?? (production ? '' : `http://127.0.0.1:${port}`));
  } catch {
    throw Error('Задайте корректную настройку APP_ORIGIN');
  }

  if (
    !['http:', 'https:'].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    (production && origin.protocol !== 'https:')
  ) {
    throw Error('APP_ORIGIN должен быть origin приложения; в production требуется HTTPS');
  }

  let password = env.PGPASSWORD;
  if (!password && !production && existsSync(secretFile)) {
    password = readFileSync(secretFile, 'utf8').match(/^DB_API_PASSWORD=([a-f0-9]{40})\r?$/m)?.[1];
  }
  if (!password) {
    throw Error('Задайте PGPASSWORD; для локальной разработки сначала выполните npm run db:up');
  }
  if ((env.PGUSER ?? 'timetable_api') !== 'timetable_api') {
    throw Error('PGUSER должен быть timetable_api');
  }
  if ((env.PGDATABASE ?? 'schedule_app') !== 'schedule_app') {
    throw Error('PGDATABASE должен быть schedule_app');
  }

  return {
    host: env.HOST ?? '127.0.0.1',
    port,
    origin: origin.origin,
    secureCookie: production,
    sessionTtlSeconds: integer(env, 'SESSION_TTL_SECONDS', 28_800, 60, 604_800),
    loginLimit: integer(env, 'LOGIN_RATE_LIMIT', 10, 1, 1000),
    loginWindowMs: integer(env, 'LOGIN_WINDOW_SECONDS', 60, 1, 3600) * 1000,
    database: {
      host: env.PGHOST ?? '127.0.0.1',
      port: integer(env, 'PGPORT', 55433, 1, 65535),
      database: 'schedule_app',
      user: 'timetable_api',
      password,
      max: integer(env, 'PGPOOL_MAX', 10, 1, 50),
    },
  };
}
