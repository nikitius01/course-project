import type { PoolClient } from 'pg';
import type { Term } from '../../../shared/calendar.ts';
import { AppError } from '../domain/errors.ts';
import {
  conflicts,
  expand,
  slotKey,
  type Context,
  type Entry,
  type Load,
  type Occupied,
  type Room,
} from '../domain/planning.ts';

export type Schedule = {
  id: string;
  termId: string;
  groupId: string;
  status: string;
  revision: string;
};

export const missing = () => new AppError(404, 'NOT_FOUND', 'Запись не найдена.');
export const invalid = (message: string) => new AppError(422, 'INVALID_PLAN', message);

export const loadFields = `
  load_id::text id,
  group_id::text "groupId",
  term_id::text "termId",
  discipline_id::text "disciplineId",
  lesson_type "lessonType",
  pair_count "pairCount",
  required_room_type "requiredRoomType",
  xmin::text version
`;

export const scheduleFields = `
  schedule_id::text id,
  term_id::text "termId",
  group_id::text "groupId",
  status,
  revision::text,
  source_id::text "sourceId",
  author_id::text "authorId",
  published_by::text "publishedBy",
  published_at "publishedAt"
`;

export const tag = (id: string, version: string) => '"' + id + '-' + version + '"';

export function match(expected: string | undefined, actual: string) {
  if (!expected) {
    throw new AppError(428, 'VERSION_REQUIRED', 'Укажите If-Match из карточки.');
  }
  if (actual !== expected) {
    throw new AppError(412, 'STALE_VERSION', 'Обновите устаревшую версию.');
  }
}

export function draft(s: Schedule) {
  if (s.status !== 'DRAFT') {
    throw new AppError(409, 'NOT_DRAFT', 'Изменять можно только черновик.');
  }
}

export async function schedule(c: PoolClient, id: string) {
  const row = (
    await c.query<Schedule>(
      `SELECT ${scheduleFields} FROM timetable.schedule WHERE schedule_id = $1`,
      [id],
    )
  ).rows[0];
  if (!row) {
    throw missing();
  }

  return row;
}

export async function load(c: PoolClient, id: string) {
  const row = (
    await c.query<Load & { version: string }>(
      `SELECT ${loadFields} FROM timetable.study_load WHERE load_id = $1`,
      [id],
    )
  ).rows[0];
  if (!row) {
    throw missing();
  }

  return row;
}

export async function entries(c: PoolClient, id: string) {
  return (
    await c.query<Entry>(
      `
        SELECT
          entry_no "entryNo",
          load_id::text "loadId",
          teacher_id::text "teacherId",
          room_id::text "roomId",
          slot_id "slotId",
          pinned,
          CASE
            WHEN single_date IS NULL THEN jsonb_build_object('kind', 'weekly', 'dayOfWeek', day_of_week, 'weekType', week_type)
            ELSE jsonb_build_object('kind', 'once', 'date', single_date)
          END pattern
        FROM
          timetable.schedule_entry
        WHERE
          schedule_id = $1
        ORDER BY
          entry_no
      `,
      [id],
    )
  ).rows;
}

export async function context(
  c: PoolClient,
  termId: string,
  groupId: string,
  ids: string[],
): Promise<Context> {
  const base = (
    await c.query<Term & { students: number }>(
      `
        SELECT
          starts_on::text "startsOn",
          ends_on::text "endsOn",
          students
        FROM
          timetable.academic_term
          CROSS JOIN timetable.group_size
        WHERE
          term_id = $1
          AND group_id = $2
      `,
      [termId, groupId],
    )
  ).rows[0];
  if (!base) {
    throw missing();
  }

  const selected = await c.query(
    `
      SELECT
        group_id
      FROM
        timetable.schedule
      WHERE
        schedule_id = ANY ($1::bigint[])
        AND status = 'DRAFT'
        AND term_id = $2
    `,
    [ids, termId],
  );
  if (new Set(selected.rows.map((r) => r.group_id)).size !== ids.length) {
    throw invalid('Выберите по одному черновику каждой группы в одном семестре.');
  }

  const related = await c.query(
    `
      SELECT
        root_id id
      FROM
        timetable.group_tree
      WHERE
        member_id = $1
      UNION
      SELECT
        member_id
      FROM
        timetable.group_tree
      WHERE
        root_id = $1
    `,
    [groupId],
  );
  const rooms = await c.query<Room>(`
      SELECT
        room_id::text id,
        number,
        building_id::text "buildingId",
        name building,
        capacity,
        room_type "roomType"
      FROM
        timetable.room
        JOIN timetable.building USING (building_id)
      ORDER BY
        name,
        number
    `);
  const slots = await c.query('SELECT slot_id, lesson_no FROM timetable.time_slot');
  const grants = await c.query(
    'SELECT teacher_id, discipline_id FROM timetable.teacher_discipline',
  );
  const blocks = await c.query(
    `
      SELECT
        teacher_id,
        block_date::text AS "day",
        slot_id
      FROM
        timetable.teacher_block
      WHERE
        block_date BETWEEN $1 AND $2
    `,
    [base.startsOn, base.endsOn],
  );
  // Выбранные черновики заменяют публикации только на время этой проверки.
  const busy = await c.query<Occupied>(
    `
      SELECT
        schedule_id::text "scheduleId",
        entry_no "entryNo",
        group_id::text "groupId",
        teacher_id::text "teacherId",
        room_id::text "roomId",
        lesson_date::text AS "date",
        slot_id "slotId"
      FROM
        timetable.lesson_teacher
      WHERE
        term_id = $1
        AND group_id NOT IN (
          SELECT
            group_id
          FROM
            timetable.schedule
          WHERE
            schedule_id = ANY ($2::bigint[])
        )
      UNION ALL
      SELECT
        schedule_id::text,
        entry_no,
        group_id::text,
        teacher_id::text,
        room_id::text,
        original_date::text,
        slot_id
      FROM
        timetable.expanded_entry
      WHERE
        schedule_id = ANY ($2::bigint[])
    `,
    [termId, ids],
  );
  const occupied = new Map<string, Occupied[]>();
  for (const row of busy.rows) {
    const key = slotKey(row.date, row.slotId);
    if (!occupied.has(key)) {
      occupied.set(key, []);
    }

    occupied.get(key)!.push(row);
  }

  return {
    term: base,
    groupId,
    students: base.students,
    rooms: rooms.rows,
    occupied,
    slots: new Map(slots.rows.map((r) => [r.slot_id, r.lesson_no])),
    related: new Set(related.rows.map((r) => r.id)),
    permissions: new Set(grants.rows.map((r) => r.teacher_id + '/' + r.discipline_id)),
    blocked: new Set(blocks.rows.map((r) => r.teacher_id + '/' + slotKey(r.day, r.slot_id))),
  };
}

export function inspect(ctx: Context, s: Schedule, item: Entry, plan: Load) {
  if (s.groupId !== plan.groupId || s.termId !== plan.termId) {
    throw invalid('Нагрузка относится к другой группе или семестру.');
  }

  const room = ctx.rooms.find((r) => r.id === item.roomId);
  if (!room) {
    throw invalid('Аудитория не найдена.');
  }

  const dates = expand(ctx.term, item.pattern);

  return {
    dates,
    conflicts: conflicts(
      ctx,
      dates,
      item.slotId,
      room,
      plan.requiredRoomType,
      { id: item.teacherId, disciplineId: plan.disciplineId },
      { scheduleId: s.id, entryNo: item.entryNo },
    ),
  };
}

export async function balance(c: PoolClient, s: Schedule) {
  const result = await c.query<{
    planned: number;
    assigned: number;
    missing: number;
    excess: number;
  }>(
    `
      WITH
        plan AS (
          SELECT
            load_id,
            pair_count,
            discipline_id,
            lesson_type
          FROM
            timetable.study_load
          WHERE
            group_id = $1
            AND term_id = $2
            AND $4 = 'DRAFT'
          UNION ALL
          SELECT
            load_id,
            pair_count,
            discipline_id,
            lesson_type
          FROM
            timetable.schedule_load_snapshot
          WHERE
            schedule_id = $3
            AND $4 <> 'DRAFT'
        ),
        actual AS (
          SELECT
            discipline_id,
            lesson_type
          FROM
            timetable.expanded_entry
          WHERE
            schedule_id = $3
            AND $4 = 'DRAFT'
          UNION ALL
          SELECT
            discipline_id,
            lesson_type
          FROM
            timetable.lesson_occurrence
          WHERE
            schedule_id = $3
            AND NOT is_cancelled
            AND $4 <> 'DRAFT'
        ),
        totals AS (
          SELECT
            discipline_id,
            lesson_type,
            count(*)::int assigned
          FROM
            actual
          GROUP BY
            1,
            2
        )
      SELECT
        load_id::text "loadId",
        discipline_id::text "disciplineId",
        lesson_type "lessonType",
        pair_count planned,
        coalesce(assigned, 0) assigned,
        greatest(0, pair_count - coalesce(assigned, 0)) missing,
        greatest(0, coalesce(assigned, 0) - pair_count) excess
      FROM
        plan
        LEFT JOIN totals USING (discipline_id, lesson_type)
      ORDER BY
        load_id
    `,
    [s.groupId, s.termId, s.id, s.status],
  );
  const totals = { planned: 0, assigned: 0, missing: 0, excess: 0 };
  for (const row of result.rows) {
    for (const k of Object.keys(totals) as (keyof typeof totals)[]) {
      totals[k] += row[k];
    }
  }

  return { scheduleId: s.id, items: result.rows, totals };
}
