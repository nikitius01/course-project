import {
  conflicts,
  slotKey,
  type Context,
  type Load,
  type Occupied,
  type Room,
} from './planning.ts';

export type Assignment = {
  groupId: string;
  loadId: string;
  teacherId: string;
  roomId: string;
  slotId: number;
  date: string;
  pinned: boolean;
};

export type Parameters = {
  termId: string;
  groupIds: string[];
  sourceDraftIds: string[];
  timeLimitMs: number;
};

export type Snapshot = {
  contexts: Map<string, Context>;
  loads: Load[];
  fixed: Assignment[];
  future: { date: string; slotId: number }[];
  populations: Map<string, { id: string; size: number }[]>;
};

type Domain = {
  load: Load;
  rooms: Room[];
  teachers: string[];
  remaining: number;
  options: number;
  reason?: string;
};

type Pulse = (assigned: number, planned: number) => Promise<boolean>;
type Cost = [number, number];

function dayCost(slots: number[]): Cost {
  return slots.length
    ? [Math.max(...slots) - Math.min(...slots) + 1 - slots.length, slots.length ** 2]
    : [0, 0];
}

// Окна и квадраты дневной нагрузки считаем отдельно для преподавателей и подгрупп.
// Общую пару учитываем в каждой подгруппе, а лабораторные разных подгрупп считаем независимо.
export function score(rows: Iterable<Occupied | Assignment>, snapshot: Snapshot): Cost {
  const days = new Map<string, { slots: number[]; weight: number }>();
  const numbers = snapshot.contexts.values().next().value!.slots;
  const order = new Map([...numbers].sort((a, b) => a[1] - b[1]).map(([id], i) => [id, i]));
  for (const row of rows) {
    const add = (key: string, weight: number) => {
      const k = key + '/' + row.date;
      if (!days.has(k)) {
        days.set(k, { slots: [], weight });
      }

      days.get(k)!.slots.push(order.get(row.slotId)!);
    };
    add('t' + row.teacherId, 1);
    for (const cohort of snapshot.populations.get(row.groupId) ?? []) {
      add('g' + cohort.id, cohort.size);
    }
  }

  let gaps = 0,
    spread = 0;
  for (const { slots, weight } of days.values()) {
    const [g, s] = dayCost(slots);
    gaps += g * weight;
    spread += s * weight;
  }

  return [gaps, spread];
}

export async function generate(input: Snapshot, limitMs: number, pulse: Pulse) {
  const start = performance.now();
  const first = input.contexts.values().next().value!;
  const occupied = first.occupied;
  const baseline = [...occupied.values()].flat();
  const planned = input.loads.reduce((n, l) => n + l.pairCount, 0);
  const fixedCounts = new Map<string, number>();
  for (const a of input.fixed) {
    fixedCounts.set(a.loadId, (fixedCounts.get(a.loadId) ?? 0) + 1);
  }

  const domains: Domain[] = input.loads.map((load) => {
    const ctx = input.contexts.get(load.groupId)!;
    const teachers = [...ctx.permissions]
      .filter((k) => k.endsWith('/' + load.disciplineId))
      .map((k) => k.split('/')[0]!);
    const rooms = ctx.rooms.filter(
      (r) =>
        r.capacity >= ctx.students &&
        (!load.requiredRoomType || load.requiredRoomType === r.roomType),
    );
    const remaining = load.pairCount - (fixedCounts.get(load.id) ?? 0);
    const reason = !ctx.students
      ? 'EMPTY_GROUP'
      : !teachers.length
        ? 'NO_TEACHER_PERMISSION'
        : !rooms.length
          ? 'NO_SUITABLE_ROOM'
          : !input.future.length
            ? 'NO_FUTURE_SLOTS'
            : undefined;

    return { load, rooms, teachers, remaining, options: 0, ...(reason ? { reason } : {}) };
  });
  const available = domains.filter((d) => !d.reason && d.remaining > 0);
  let upper = input.fixed.length;
  const path: Assignment[] = [];
  let best = [...input.fixed];
  let cost = score(baseline, input);
  let stop: 'CANCELLED' | 'TIMED_OUT' | undefined;
  let last = start,
    steps = 0,
    improvements = 0;

  async function check() {
    const now = performance.now();
    if (now - last >= 150 || !steps) {
      if (await pulse(best.length, planned)) {
        stop = 'CANCELLED';
      }

      last = performance.now();
    }
    if (!stop && performance.now() - start >= limitMs) {
      stop = 'TIMED_OUT';
    }

    return !!stop;
  }

  function remember() {
    const count = input.fixed.length + path.length;
    if (count < best.length) {
      return;
    }

    const next = score([...baseline, ...path], input);
    if (count === upper) {
      improvements++;
    }
    if (count > best.length || next[0] < cost[0] || (next[0] === cost[0] && next[1] < cost[1])) {
      best = [...input.fixed, ...path];
      cost = next;
    }
  }

  // В пределах одной пары доступность аудитории и преподавателя проверяем независимо.
  // Назначение меняет число вариантов только для этой пары.
  function options(d: Domain, key: string) {
    const ctx = input.contexts.get(d.load.groupId)!;
    const busy = occupied.get(key) ?? [];
    if (busy.some((r) => ctx.related.has(r.groupId))) {
      return 0;
    }

    const teachers = d.teachers.filter(
      (t) => !ctx.blocked.has(t + '/' + key) && !busy.some((r) => r.teacherId === t),
    );
    const rooms = d.rooms.filter((room) => !busy.some((r) => r.roomId === room.id));

    return teachers.length * rooms.length;
  }

  async function prepare() {
    if (await check()) {
      return;
    }

    for (const d of available) {
      for (const { date, slotId } of input.future) {
        if (++steps % 128 === 0 && (await check())) {
          return;
        }

        d.options += options(d, slotKey(date, slotId));
      }

      if (!d.options) {
        d.reason = 'RESOURCE_CONFLICT';
      } else {
        upper += d.remaining;
      }
    }
  }

  // При поиске в глубину перебираем варианты по мере необходимости.
  // Если часть нагрузки разместить не удаётся, продолжаем поиск для остальных занятий.
  async function search(todo: Domain[], remaining: number): Promise<void> {
    if (stop || improvements >= 64 || input.fixed.length + path.length + remaining < best.length) {
      return;
    }
    if (await check()) {
      return;
    }

    steps++;
    remember();
    if (!todo.length) {
      return;
    }

    const breadth = (d: Domain) => d.options;
    const d = todo.reduce((x, y) => (breadth(x) <= breadth(y) ? x : y));
    const rest = todo.filter((x) => x !== d);
    if (!d.options) {
      return search(rest, remaining - d.remaining);
    }

    const { load } = d;
    const ctx = input.contexts.get(load.groupId)!;
    const daily = new Map<string, number>();
    for (const row of [...baseline, ...path]) {
      if (ctx.related.has(row.groupId)) {
        daily.set(row.date, (daily.get(row.date) ?? 0) + 1);
      }
    }

    const times = [...input.future].sort(
      (x, y) =>
        (daily.get(x.date) ?? 0) - (daily.get(y.date) ?? 0) ||
        first.slots.get(x.slotId)! - first.slots.get(y.slotId)!,
    );
    for (const { date, slotId } of times) {
      const key = slotKey(date, slotId);
      const bucket = occupied.get(key) ?? [];
      if (bucket.some((r) => ctx.related.has(r.groupId))) {
        continue;
      }

      for (const teacherId of d.teachers) {
        for (const room of d.rooms) {
          if (++steps % 128 === 0 && (await check())) {
            return;
          }
          if (
            conflicts(ctx, [date], slotId, room, load.requiredRoomType, {
              id: teacherId,
              disciplineId: load.disciplineId,
            }).length
          ) {
            continue;
          }

          const row = {
            groupId: load.groupId,
            loadId: load.id,
            teacherId,
            roomId: room.id,
            date,
            slotId,
            pinned: false,
          };
          const next = d.remaining > 1 ? [...rest, { ...d, remaining: d.remaining - 1 }] : rest;
          const prior = next.map((other) => options(other, key));
          path.push(row);
          occupied.set(key, bucket);
          bucket.push({ ...row, scheduleId: 'candidate', entryNo: path.length });
          const updated = next.map((other, i) => ({
            ...other,
            options: other.options - prior[i]! + options(other, key),
          }));
          await search(updated, remaining - 1);
          bucket.pop();
          path.pop();
          if (stop || improvements >= 64) {
            return;
          }
        }
      }
    }

    await search(rest, remaining - d.remaining);
  }

  await prepare();
  await search(
    available.filter((d) => !d.reason),
    upper - input.fixed.length,
  );
  const status = stop ?? (best.length === planned ? 'COMPLETED' : 'PARTIAL');
  const items = domains.map((d) => {
    const assigned = best.filter((a) => a.loadId === d.load.id).length;
    const missing = d.load.pairCount - assigned;

    return {
      loadId: d.load.id,
      groupId: d.load.groupId,
      planned: d.load.pairCount,
      assigned,
      missing,
      excess: 0,
      reason: missing ? (d.reason ?? stop ?? 'RESOURCE_CONFLICT') : null,
    };
  });

  return {
    status,
    assignments: best,
    summary: {
      items,
      planned,
      assigned: best.length,
      missing: planned - best.length,
      gaps: cost[0],
      spread: cost[1],
      elapsedMs: Math.round(performance.now() - start),
    },
  };
}
