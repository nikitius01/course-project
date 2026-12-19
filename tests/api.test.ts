import test from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../backend/src/api/app.ts';

test('API проверяется через inject без внешнего порта', async t => {
  const api = createApi();
  t.after(() => api.close());
  const health = await api.inject({ method: 'GET', url: '/health/live' });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { status: 'ok' });
  const term = { startsOn: '2026-08-31', endsOn: '2026-12-26' };
  const post = (pattern: object) => api.inject({
    method: 'POST', url: '/api/v1/calendar/preview', payload: { term, pattern }
  });
  const valid = await post({ kind: 'weekly', dayOfWeek: 1, weekType: 'ODD' });
  assert.equal(valid.statusCode, 200);
  assert.equal(valid.json().count, 9);
  const once = await post({ kind: 'once', date: '2026-09-01' });
  assert.deepEqual(once.json(), { count: 1, dates: ['2026-09-01'] });
  const sunday = await post({ kind: 'once', date: '2026-09-06' });
  assert.equal(sunday.statusCode, 422);
  assert.deepEqual(sunday.json(), { code: 'OUTSIDE_CALENDAR', field: 'pattern.date' });
  const mixed = await post({ kind: 'once', date: '2026-09-01', dayOfWeek: 1 });
  assert.equal(mixed.statusCode, 400);
  const invalid = await post({ kind: 'weekly', dayOfWeek: '1', weekType: 'EVEN' });
  assert.equal(invalid.statusCode, 400);
});
