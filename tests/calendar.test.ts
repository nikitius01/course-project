import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { preview } from '../backend/src/application/preview.ts';
import { datesFor, CalendarViolation } from '../backend/src/domain/calendar.ts';
import type { Pattern, PreviewResult } from '../shared/calendar.ts';

const term = { startsOn: '2026-08-31', endsOn: '2026-12-26' };

const monday = (weekType: 'ALL' | 'ODD' | 'EVEN'): Pattern => ({
  kind: 'weekly',
  dayOfWeek: 1,
  weekType,
});

test('T19: 9 нечётных и 8 чётных недель без пересечений', () => {
  const odd = datesFor(term, monday('ODD'));
  const even = datesFor(term, monday('EVEN'));
  assert.equal(odd.length, 9);
  assert.equal(even.length, 8);
  assert.equal(odd[0], term.startsOn);
  assert.equal(even[0], '2026-09-07');
  assert.deepEqual([...new Set([...odd, ...even])].sort(), datesFor(term, monday('ALL')));
});

test('10 лекций по датам без округления до полной серии', () => {
  const { dates } = preview({ term, pattern: monday('ODD') });
  assert.equal(
    new Set([...dates, ...datesFor(term, { kind: 'once', date: '2026-09-07' })]).size,
    10,
  );
});

test('Неполная неделя на границе года', () => {
  const short = { startsOn: '2026-12-28', endsOn: '2027-01-05' };
  assert.deepEqual(datesFor(short, monday('EVEN')), ['2027-01-04']);
  assert.deepEqual(datesFor(short, { kind: 'weekly', dayOfWeek: 3, weekType: 'ALL' }), [
    '2026-12-30',
  ]);
});

test('Неверные даты, выход за семестр и воскресенье отклоняются', () => {
  for (const date of ['2026-02-29', '2026-09-31', '2026-09-06', '2026-12-28', '2026-08-29']) {
    assert.throws(() => datesFor(term, { kind: 'once', date }), CalendarViolation);
  }

  assert.deepEqual(datesFor(term, { kind: 'once', date: term.endsOn }), [term.endsOn]);
});

test('Семестр и номер дня соответствуют ограничениям PostgreSQL', () => {
  for (const invalid of [
    { startsOn: '2026-09-01' },
    { endsOn: '2026-08-30' },
    { endsOn: '2027-04-01' },
  ]) {
    assert.throws(() => datesFor({ ...term, ...invalid }, monday('ALL')), CalendarViolation);
  }

  for (const dayOfWeek of [0, 1.5, 7]) {
    assert.throws(
      () => datesFor(term, { kind: 'weekly', dayOfWeek, weekType: 'ALL' }),
      CalendarViolation,
    );
  }
});

test('T13: отдельный процесс раскрывает 288 строк учебного шаблона в 2448 дат', () => {
  const batch = Array.from({ length: 288 }, (_, i) => ({
    term,
    pattern: {
      kind: 'weekly',
      dayOfWeek: 1 + Math.floor((i % 48) / 8),
      weekType: i % 2 === 0 ? 'ODD' : 'EVEN',
    },
  }));
  const file = fileURLToPath(new URL('../backend/src/worker/preview.ts', import.meta.url));
  const result = spawnSync(process.execPath, [file], {
    input: JSON.stringify(batch),
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  const rows: PreviewResult[] = JSON.parse(result.stdout);
  assert.equal(rows.length, 288);
  for (let g = 0; g < 6; g++) {
    assert.equal(
      rows.slice(g * 48, (g + 1) * 48).reduce((n, r) => n + r.count, 0),
      408,
    );
  }

  assert.equal(
    rows.reduce((n, r) => n + r.count, 0),
    2448,
  );
});
