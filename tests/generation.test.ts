import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generate, type Snapshot } from '../backend/src/domain/generation.ts';
import { slotKey, type Context } from '../backend/src/domain/planning.ts';

const date = '2026-08-31';

function example(): Snapshot {
  const ctx: Context = {
    groupId: '1',
    students: 15,
    term: { startsOn: date, endsOn: date },
    related: new Set(['1']),
    blocked: new Set(),
    occupied: new Map(),
    permissions: new Set(['1/1', '2/2']),
    slots: new Map([
      [1, 1],
      [2, 2],
      [3, 3],
    ]),
    rooms: [
      { id: '1', number: '101', buildingId: '1', building: 'А', capacity: 16, roomType: 'GENERAL' },
    ],
  };
  return {
    contexts: new Map([['1', ctx]]),
    loads: [
      {
        id: '1',
        groupId: '1',
        disciplineId: '1',
        termId: '1',
        lessonType: 'LECTURE',
        pairCount: 1,
        requiredRoomType: null,
      },
    ],
    fixed: [],
    future: [1, 2].map((slotId) => ({ date, slotId })),
    populations: new Map([['1', [{ id: '1', size: 15 }]]]),
  };
}

test('T22. Из двух вариантов с одинаковой нагрузкой выбран второй, без окна', async () => {
  const input = example();
  const pin = {
    groupId: '1',
    teacherId: '1',
    roomId: '1',
    loadId: '1',
    date,
    slotId: 3,
    pinned: true,
  };
  input.fixed.push(pin);
  input.loads[0]!.pairCount++;
  input.contexts
    .get('1')!
    .occupied.set(slotKey(date, 3), [{ ...pin, scheduleId: '1', entryNo: 1 }]);
  const result = await generate(input, 1000, async () => false);
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.summary.gaps, 0);
  assert.equal(result.assignments[1]!.slotId, 2);
});

test('При конфликте поиск возвращается к первому выбору и освобождает пару', async () => {
  const input = example();
  input.future.push({ date, slotId: 3 });
  input.loads.push({ ...input.loads[0]!, id: '2', disciplineId: '2', pairCount: 2 });
  input.contexts.get('1')!.blocked.add('1/' + slotKey(date, 3));
  input.contexts.get('1')!.blocked.add('2/' + slotKey(date, 2));
  const result = await generate(input, 1000, async () => false);
  assert.equal(result.status, 'COMPLETED');
  assert.deepEqual(result.assignments.map((a) => [a.loadId, a.slotId]).sort(), [
    ['1', 2],
    ['2', 1],
    ['2', 3],
  ]);
});
