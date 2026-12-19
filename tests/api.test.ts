import test from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../backend/src/api/app.ts';
import { loadConfig } from '../backend/src/infrastructure/config.ts';

test('liveness не требует БД, readiness сообщает её отсутствие, календарь закрыт для гостя', async (t) => {
  const api = createApi();
  t.after(() => api.close());
  const health = await api.inject({ method: 'GET', url: '/health/live' });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { status: 'ok' });
  assert.equal((await api.inject('/health/ready')).statusCode, 503);
  assert.equal(
    (await api.inject({ method: 'POST', url: '/api/v1/calendar/preview', payload: {} })).statusCode,
    401,
  );
  const unavailable = await api.inject({
    method: 'POST',
    url: '/api/v1/session',
    headers: { origin: 'http://127.0.0.1:3000' },
    payload: { login: 'teacher1', password: 'temporary-password' },
  });
  assert.equal(unavailable.statusCode, 503);
  assert.equal(unavailable.json().code, 'DATABASE_UNAVAILABLE');
});

test('конфигурация ограничивает БД и техническую роль; production требует HTTPS и отдельный секрет', () => {
  const env = { NODE_ENV: 'test', PGPASSWORD: 'fixture-only' };
  const config = loadConfig(env);
  assert.equal(config.database.user, 'timetable_api');
  assert.equal(config.database.database, 'schedule_app');
  assert.equal(config.database.port, 55433);
  assert.throws(() => loadConfig({ ...env, PGDATABASE: 'electronic_schedule' }), /PGDATABASE/);
  assert.throws(() => loadConfig({ ...env, PGUSER: 'schedule_owner' }), /PGUSER/);
  assert.throws(() => loadConfig({ ...env, PORT: '12x' }), /PORT/);
  assert.throws(() => loadConfig({ ...env, PGPOOL_MAX: '0' }), /PGPOOL_MAX/);
  assert.throws(
    () => loadConfig({ ...env, NODE_ENV: 'production', APP_ORIGIN: 'http://example.test' }),
    /HTTPS/,
  );
  assert.throws(
    () => loadConfig({ NODE_ENV: 'production', APP_ORIGIN: 'https://example.test' }),
    /PGPASSWORD/,
  );
  assert.throws(() => loadConfig({ ...env, APP_ORIGIN: 'http://example.test/path' }), /APP_ORIGIN/);
  const production = loadConfig({
    ...env,
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://example.test',
  });
  assert.equal(production.secureCookie, true);
});
