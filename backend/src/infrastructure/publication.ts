import type { PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { AppError } from '../domain/errors.ts';
import { checkId } from '../domain/catalog.ts';
import { conflicts, slotKey, type Load, type Occupied } from '../domain/planning.ts';
import { context, draft, invalid, loadFields, schedule, type Schedule } from './planning.ts';
import { revision } from './generation.ts';

export type Position = {
  date: string;
  slotId: number;
  teacherId: string;
  disciplineId: string;
  roomId: string;
};

type Row = Position & {
  entryNo: number;
  lessonType: string;
  cancelled: boolean;
  changeId: string | null;
  original: Position;
  delta: Partial<Position>;
  reason: string | null;
};

type Decision =
  | { changeId: string; action: 'keep'; draftId: string; entryNo: number; originalDate: string }
  | { changeId: string; action: 'discard'; reason: string };

export type Batch = { drafts: { id: string; revision: string }[]; changeDecisions?: Decision[] };

export function fingerprint(value: unknown): string {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      ),
    )
    .digest('hex');
}

export function position(r: Position): Position {
  const { date, slotId, teacherId, roomId, disciplineId } = r;
  return { date, slotId, teacherId, roomId, disciplineId };
}

const identity = (r: Row) => JSON.stringify([r.lessonType, position(r)]);

export async function occurrences(c: PoolClient, s: Schedule) {
  const original = `jsonb_build_object('date',e.original_date,'slotId',e.slot_id,'teacherId',e.teacher_id::text,
    'disciplineId',e.discipline_id::text,'roomId',e.room_id::text)`;
  return (
    await c.query<Row>(
      `
        SELECT
          e.entry_no "entryNo",
          e.lesson_type "lessonType",
          ${original} original,
          coalesce(o.lesson_date, e.original_date)::text AS date,
          coalesce(o.slot_id, e.slot_id) "slotId",
          coalesce(o.teacher_id, e.teacher_id)::text "teacherId",
          coalesce(o.room_id, e.room_id)::text "roomId",
          coalesce(o.discipline_id, e.discipline_id)::text "disciplineId",
          coalesce(o.is_cancelled, false) cancelled,
          ch.change_id::text "changeId",
          ch.reason,
          jsonb_strip_nulls(
            jsonb_build_object(
              'date',
              ch.new_date,
              'slotId',
              ch.new_slot_id,
              'teacherId',
              ch.new_teacher_id::text,
              'roomId',
              ch.new_room_id::text,
              'disciplineId',
              ch.new_discipline_id::text
            )
          ) delta
        FROM
          timetable.expanded_entry e
          LEFT JOIN timetable.lesson_occurrence o USING (schedule_id, entry_no, original_date)
          LEFT JOIN timetable.schedule_change ch
            ON (ch.schedule_id, ch.entry_no, ch.lesson_date)
             = (e.schedule_id, e.entry_no, e.original_date)
        WHERE
          e.schedule_id = $1
        ORDER BY
          e.original_date,
          e.slot_id,
          e.entry_no
      `,
      [s.id],
    )
  ).rows;
}

export async function compare(c: PoolClient, id: string, otherId: string) {
  const a = await schedule(c, id),
    b = await schedule(c, otherId);
  if (a.termId !== b.termId || a.groupId !== b.groupId) {
    throw invalid('Выберите версии одной группы и семестра.');
  }

  const before = await occurrences(c, a),
    after = await occurrences(c, b);
  // Сравниваем занятия с учётом повторов. Для замены ищем однозначное совпадение
  // по исходному назначению либо по фактической дате и номеру пары.
  const available = new Map<string, Row[]>();
  for (const row of after) {
    if (!row.cancelled) {
      const key = identity(row);
      if (!available.has(key)) {
        available.set(key, []);
      }

      available.get(key)!.push(row);
    }
  }

  const left = before.filter((r) => !r.cancelled && !available.get(identity(r))?.pop());
  const right = new Set([...available.values()].flat());
  const changed: { before: Row; after: Row }[] = [],
    removed: Row[] = [];
  for (const row of left) {
    const sameOrigin = [...right].filter(
      (r) =>
        r.lessonType === row.lessonType &&
        JSON.stringify(position(r.original)) === JSON.stringify(position(row.original)),
    );
    const candidates = sameOrigin.length
      ? sameOrigin
      : [...right].filter((r) => r.date === row.date && r.slotId === row.slotId);
    if (candidates.length === 1) {
      changed.push({ before: row, after: candidates[0]! });
      right.delete(candidates[0]!);
    } else {
      removed.push(row);
    }
  }

  return {
    before: a,
    after: b,
    removed,
    added: [...right],
    changed,
    changesBefore: before.filter((r) => r.changeId),
    changesAfter: after.filter((r) => r.changeId),
  };
}

// Для каждой проверки один раз получаем время PostgreSQL в часовом поясе расписания.
async function cutoff(c: PoolClient) {
  const times = await c.query(`
      SELECT
        slot_id,
        to_char(
          (clock_timestamp() AT TIME ZONE 'Europe/Minsk') - (start_time - time '00:00'),
          'YYYY-MM-DD'
        ) AS day
      FROM
        timetable.time_slot
    `);
  const days = new Map<number, string>(times.rows.map((r) => [r.slot_id, r.day]));

  return (r: Position) => r.date <= days.get(r.slotId)!;
}

export async function review(c: PoolClient, actor: string, batch: Batch) {
  const drafts: Schedule[] = [];
  for (const ref of batch.drafts) {
    const s = await schedule(c, checkId(ref.id));
    if (s.revision !== ref.revision) {
      throw new AppError(412, 'STALE_VERSION', 'Обновите версию расписания.');
    }

    draft(s);
    if (drafts.some((x) => x.termId !== s.termId || x.groupId === s.groupId)) {
      throw invalid('Выберите по одному черновику на группу в одном семестре.');
    }

    drafts.push(s);
  }

  const termId = drafts[0]!.termId;
  const prior = await c.query(
    `
      SELECT
        schedule_id,
        group_id
      FROM
        timetable.schedule
      WHERE
        status = 'PUBLISHED'
        AND term_id = $1
        AND group_id = ANY ($2::bigint[])
    `,
    [termId, drafts.map((s) => s.groupId)],
  );
  const past = await cutoff(c);
  const decisions: Decision[] = [],
    unresolved: object[] = [],
    issues: object[] = [],
    versions: object[] = [];
  const balances: {
    scheduleId: string;
    loadId: string;
    planned: number;
    assigned: number;
    missing: number;
    excess: number;
  }[] = [];
  const given = new Map<string, Decision>();
  for (const choice of batch.changeDecisions ?? []) {
    if (given.has(choice.changeId)) {
      throw invalid('Для одной правки требуется одно решение.');
    }
    if (choice.action === 'discard' && !choice.reason.trim()) {
      throw invalid('Укажите причину исключения.');
    }

    given.set(choice.changeId, choice);
  }

  let occupied: Map<string, Occupied[]> | undefined;
  for (const s of drafts) {
    const previous = prior.rows.find((r) => r.group_id === s.groupId)?.schedule_id;
    const before = previous ? await occurrences(c, await schedule(c, previous)) : [];
    const rows = await occurrences(c, s);
    const stale = await c.query(
      `
        SELECT
          e.entry_no
        FROM
          timetable.schedule_entry e
          JOIN timetable.study_load l USING (load_id)
        WHERE
          e.schedule_id = $1
          AND (l.group_id, l.term_id, l.discipline_id, l.lesson_type)
            IS DISTINCT FROM ($2::bigint, $3::bigint, e.discipline_id, e.lesson_type)
      `,
      [s.id, s.groupId, s.termId],
    );
    for (const row of stale.rows) {
      issues.push({ code: 'STALE_LOAD', scheduleId: s.id, entryNo: row.entry_no });
    }

    const used = new Set<Row>();
    for (const old of before) {
      if (!old.changeId) {
        continue;
      }

      const changeId = old.changeId;
      let choice = given.get(changeId);
      if (past(old)) {
        // Копии содержат исходный шаблон, а в созданных генератором черновиках
        // уже могут быть учтены изменения прошедших занятий.
        const exact = rows.filter(
          (r) =>
            r.lessonType === old.lessonType &&
            JSON.stringify(position(old.original)) === JSON.stringify(position(r)),
        );
        choice =
          exact.length === 1
            ? {
                changeId,
                action: 'keep',
                draftId: s.id,
                entryNo: exact[0]!.entryNo,
                originalDate: exact[0]!.date,
              }
            : { changeId, action: 'discard', reason: 'История учтена по фактическим занятиям.' };
      } else if (!choice) {
        unresolved.push({ draftId: s.id, previousId: previous, ...old });
        continue;
      } else {
        given.delete(changeId);
      }

      decisions.push(choice);
      if (choice.action === 'discard') {
        continue;
      }

      const target = rows.find(
        (r) => r.entryNo === choice.entryNo && r.original.date === choice.originalDate,
      );
      if (
        !target ||
        choice.draftId !== s.id ||
        used.has(target) ||
        target.lessonType !== old.lessonType
      ) {
        throw invalid('Укажите уникальную исходную пару той же группы и вида занятия.');
      }

      used.add(target);
      Object.assign(target, old.delta, { cancelled: old.cancelled });
      if (
        !target.cancelled &&
        JSON.stringify(position(target)) === JSON.stringify(position(target.original))
      ) {
        issues.push({ code: 'EMPTY_CHANGE', changeId, date: target.date, slotId: target.slotId });
      }
    }

    const active = rows.filter((r) => !r.cancelled);
    const history = (list: Row[]) =>
      list
        .filter((r) => !r.cancelled && past(r))
        .map(identity)
        .sort();
    if (previous && JSON.stringify(history(before)) !== JSON.stringify(history(active))) {
      issues.push({
        code: 'HISTORY_CHANGED',
        scheduleId: s.id,
        action: 'Верните фактические занятия прошедших дат.',
      });
    }
    if (!active.length) {
      issues.push({ code: 'EMPTY_SCHEDULE', scheduleId: s.id });
    }

    versions.push({
      draftId: s.id,
      groupId: s.groupId,
      replaces: previous ?? null,
      count: active.length,
    });
    const ctx = await context(c, termId, s.groupId, []);
    if (!occupied) {
      occupied = ctx.occupied;
      const replaced = new Set(drafts.map((d) => d.groupId));
      for (const [k, v] of occupied) {
        occupied.set(
          k,
          v.filter((x) => !replaced.has(x.groupId)),
        );
      }
    }

    ctx.occupied = occupied;
    const loads = (
      await c.query<Load>(
        `
          SELECT
            ${loadFields}
          FROM
            timetable.study_load
          WHERE
            term_id = $1
            AND group_id = $2
          ORDER BY
            load_id
        `,
        [termId, s.groupId],
      )
    ).rows;
    const counts = new Map<string, number>();
    for (const row of active) {
      const { date, slotId, teacherId, roomId, entryNo, disciplineId } = row;
      const plan = loads.find(
        (l) => l.disciplineId === disciplineId && l.lessonType === row.lessonType,
      );
      const room = ctx.rooms.find((r) => r.id === roomId);
      if (!plan || !room) {
        issues.push({ code: 'STALE_LOAD', scheduleId: s.id, date, slotId });
        continue;
      }

      counts.set(plan.id, (counts.get(plan.id) ?? 0) + 1);
      const found = conflicts(ctx, [date], slotId, room, plan.requiredRoomType, {
        id: teacherId,
        disciplineId,
      });
      issues.push(...found.map((x) => ({ ...x, scheduleId: s.id, entryNo })));
      const key = slotKey(date, slotId);
      if (!occupied.has(key)) {
        occupied.set(key, []);
      }

      occupied
        .get(key)!
        .push({ scheduleId: s.id, groupId: s.groupId, entryNo, date, slotId, roomId, teacherId });
    }

    for (const l of loads) {
      const assigned = counts.get(l.id) ?? 0,
        planned = l.pairCount;
      balances.push({
        scheduleId: s.id,
        loadId: l.id,
        planned,
        assigned,
        missing: Math.max(0, planned - assigned),
        excess: Math.max(0, assigned - planned),
      });
    }
  }

  if (given.size) {
    throw invalid('Правка отсутствует или уже относится к истории.');
  }

  const deviations = balances.filter((x) => x.assigned !== x.planned);
  const valid = !issues.length && !unresolved.length && !deviations.length;
  const validationId = valid
    ? fingerprint({ actor, batch, revision: await revision(c), decisions })
    : null;

  return {
    valid,
    validationId,
    termId,
    versions,
    conflicts: issues,
    balances,
    deviations,
    unresolved,
    decisions,
  };
}
