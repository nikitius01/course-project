import type { PoolClient } from 'pg';
import { checkId } from '../domain/catalog.ts';
import { AppError } from '../domain/errors.ts';
import { conflicts, expand, slotKey } from '../domain/planning.ts';
import { context, invalid, match, missing, tag } from './planning.ts';
import { position, type Position } from './publication.ts';

export type Change = Partial<Position> & { cancelled?: boolean; reason?: string };

export async function editLesson(
  c: PoolClient,
  id: string,
  etag: string | undefined,
  change: Change | null,
) {
  const row = (
    await c.query(
      `
        SELECT
          o.schedule_id,
          o.entry_no,
          o.original_date::text AS day,
          s.group_id,
          s.term_id,
          s.revision,
          o.lesson_type,
          o.lesson_date::text AS date,
          o.slot_id,
          o.is_cancelled,
          ch.change_id,
          o.lesson_date + t.start_time <= (clock_timestamp() AT TIME ZONE 'Europe/Minsk') AS started,
          jsonb_build_object(
            'date',
            o.original_date,
            'slotId',
            e.slot_id,
            'teacherId',
            e.teacher_id::text,
            'roomId',
            e.room_id::text,
            'disciplineId',
            e.discipline_id::text
          ) AS original,
          jsonb_build_object(
            'date',
            o.lesson_date,
            'slotId',
            o.slot_id,
            'teacherId',
            o.teacher_id::text,
            'roomId',
            o.room_id::text,
            'disciplineId',
            o.discipline_id::text
          ) AS current
        FROM
          timetable.lesson_occurrence o
          JOIN timetable.schedule s USING (schedule_id)
          JOIN timetable.schedule_entry e USING (schedule_id, entry_no)
          JOIN timetable.time_slot t ON t.slot_id = o.slot_id
          LEFT JOIN timetable.schedule_change ch
            ON (ch.schedule_id, ch.entry_no, ch.lesson_date)
             = (o.schedule_id, o.entry_no, o.original_date)
        WHERE
          s.status = 'PUBLISHED'
          AND o.occurrence_id = $1
      `,
      [id],
    )
  ).rows[0];
  if (!row) {
    throw missing();
  }

  match(etag, tag(id, row.revision));
  if (row.started) {
    throw new AppError(409, 'PAST_LESSON', 'Начавшееся занятие изменить нельзя.');
  }
  if (!change && !row.change_id) {
    throw missing();
  }

  const original: Position = row.original;
  const target = position({ ...original, ...change });
  const cancelled = !!change?.cancelled;
  const same = (other: Position) => JSON.stringify(target) === JSON.stringify(position(other));
  if (
    change &&
    ((!cancelled && same(original)) || (cancelled === row.is_cancelled && same(row.current)))
  ) {
    throw invalid('Назначение не изменилось. Для восстановления используйте DELETE.');
  }
  if (!cancelled) {
    for (const v of [target.teacherId, target.disciplineId, target.roomId]) {
      checkId(v);
    }

    const ctx = await context(c, row.term_id, row.group_id, []);
    expand(ctx.term, { kind: 'once', date: target.date });
    const room = ctx.rooms.find((r) => r.id === target.roomId);
    if (!room || !ctx.slots.has(target.slotId)) {
      throw invalid('Проверьте аудиторию и номер пары.');
    }

    const future = await c.query(
      `
        SELECT
        FROM
          timetable.time_slot
        WHERE
          slot_id = $1
          AND $2::date + start_time > (clock_timestamp() AT TIME ZONE 'Europe/Minsk')
      `,
      [target.slotId, target.date],
    );
    if (!future.rowCount) {
      throw new AppError(409, 'PAST_LESSON', 'Нельзя назначить занятие в прошлом.');
    }

    const plan = (
      await c.query(
        `
          SELECT
            required_room_type
          FROM
            timetable.schedule_load_snapshot
          WHERE
            schedule_id = $1
            AND discipline_id = $2
            AND lesson_type = $3
        `,
        [row.schedule_id, target.disciplineId, row.lesson_type],
      )
    ).rows[0];
    if (!plan) {
      throw invalid('В опубликованном плане нет такой дисциплины и вида занятия.');
    }
    // Исключаем только текущее занятие, сохраняя остальные даты серии.
    const key = slotKey(row.date, row.slot_id);
    ctx.occupied.set(
      key,
      (ctx.occupied.get(key) ?? []).filter(
        (r) => r.scheduleId !== row.schedule_id || r.entryNo !== row.entry_no,
      ),
    );
    const issues = conflicts(ctx, [target.date], target.slotId, room, plan.required_room_type, {
      id: target.teacherId,
      disciplineId: target.disciplineId,
    });
    if (issues.length) {
      return { code: issues[0]!.code, conflicts: issues };
    }
  }
  if (!change) {
    await c.query('DELETE FROM timetable.schedule_change WHERE change_id = $1', [row.change_id]);
  } else {
    const delta = (key: keyof Position) =>
      cancelled || target[key] === original[key] ? null : target[key];
    await c.query(
      `
        INSERT INTO
          timetable.schedule_change (
            schedule_id,
            entry_no,
            lesson_date,
            new_date,
            new_slot_id,
            new_teacher_id,
            new_room_id,
            new_discipline_id,
            is_cancelled,
            reason
          )
        VALUES
          ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (schedule_id, entry_no, lesson_date) DO UPDATE
        SET
          new_date = excluded.new_date,
          new_slot_id = excluded.new_slot_id,
          new_teacher_id = excluded.new_teacher_id,
          new_room_id = excluded.new_room_id,
          new_discipline_id = excluded.new_discipline_id,
          is_cancelled = excluded.is_cancelled,
          reason = excluded.reason
      `,
      [
        row.schedule_id,
        row.entry_no,
        row.day,
        delta('date'),
        delta('slotId'),
        delta('teacherId'),
        delta('roomId'),
        delta('disciplineId'),
        cancelled,
        change.reason,
      ],
    );
  }

  const updated = await c.query('SELECT revision FROM timetable.schedule WHERE schedule_id = $1', [
    row.schedule_id,
  ]);

  return {
    id,
    etag: tag(id, updated.rows[0].revision),
    cancelled,
    current: cancelled ? null : target,
  };
}
