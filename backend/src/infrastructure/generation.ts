import type { PoolClient } from 'pg';
import type { Assignment, Parameters, Snapshot } from '../domain/generation.ts';
import { conflicts, expand, slotKey, type Context, type Load } from '../domain/planning.ts';
import { context, entries, invalid, loadFields, schedule } from './planning.ts';
import { AppError } from '../domain/errors.ts';

export type Job = {
  id: string;
  author: string;
  parameters: Parameters;
  revision: string;
  status: string;
  progress: number;
  stale: boolean;
  cancel: boolean;
  result: Record<string, unknown> | null;
};

export const columns = `job_id::text id, author_id::text author, parameters, input_revision::text revision,
  status,progress,stale,cancel_requested AS cancel,result`;

export async function revision(c: PoolClient) {
  return String(
    (await c.query('SELECT revision FROM timetable.calendar_revision')).rows[0].revision,
  );
}

export async function sources(c: PoolClient, p: Parameters) {
  const map = new Map<string, string>();
  for (const id of p.sourceDraftIds) {
    const s = await schedule(c, id);
    if (
      s.termId !== p.termId ||
      s.status !== 'DRAFT' ||
      !p.groupIds.includes(s.groupId) ||
      map.has(s.groupId)
    ) {
      throw invalid('Выберите один исходный черновик на группу в указанном семестре.');
    }

    map.set(s.groupId, id);
  }

  return map;
}

export async function snapshot(c: PoolClient, p: Parameters, now?: Date): Promise<Snapshot> {
  const source = await sources(c, p);
  const loads = (
    await c.query<Load>(
      `
        SELECT
          ${loadFields}
        FROM
          timetable.study_load
        WHERE
          term_id = $1
          AND group_id = ANY ($2::bigint[])
        ORDER BY
          load_id
      `,
      [p.termId, p.groupIds],
    )
  ).rows;
  if (new Set(loads.map((l) => l.groupId)).size !== p.groupIds.length) {
    throw invalid('Нет нагрузки для выбранной группы.');
  }

  const first = await context(c, p.termId, p.groupIds[0]!, []);
  const contexts = new Map<string, Context>();
  const groups = await c.query(
    `
      SELECT
        z.group_id,
        z.students,
        ARRAY(
          SELECT
            member_id
          FROM
            timetable.group_tree
          WHERE
            root_id = z.group_id
          UNION
          SELECT
            root_id
          FROM
            timetable.group_tree
          WHERE
            member_id = z.group_id
        ) related
      FROM
        timetable.group_size z
      WHERE
        z.group_id = ANY ($1::bigint[])
    `,
    [p.groupIds],
  );
  for (const g of groups.rows) {
    contexts.set(g.group_id, {
      ...first,
      groupId: g.group_id,
      students: g.students,
      related: new Set(g.related),
    });
  }

  const populations: Snapshot['populations'] = new Map();
  const cohorts = await c.query(`
      SELECT
        root_id,
        member_id,
        count(*)::int size
      FROM
        timetable.group_tree
        JOIN timetable.student ON group_id = member_id
      GROUP BY
        root_id,
        member_id
    `);
  for (const row of cohorts.rows) {
    if (!populations.has(row.root_id)) {
      populations.set(row.root_id, []);
    }

    populations.get(row.root_id)!.push({ id: row.member_id, size: row.size });
  }

  const future = (
    await c.query<{ date: string; slotId: number }>(
      `
        SELECT
          (starts_on + n)::text AS date,
          slot_id AS "slotId"
        FROM
          timetable.academic_term
          CROSS JOIN LATERAL generate_series(0, ends_on - starts_on) n
          CROSS JOIN timetable.time_slot
        WHERE
          term_id = $1
          AND extract(
            isodow
            FROM
              starts_on + n
          ) <> 7
          AND starts_on + n + start_time > (coalesce($2::timestamptz, now()) AT TIME ZONE 'Europe/Minsk')
        ORDER BY
          n,
          lesson_no
      `,
      [p.termId, now],
    )
  ).rows;
  const open = new Set(future.map((r) => slotKey(r.date, r.slotId)));
  const fixed: Assignment[] = [];
  const history = await c.query(
    `
      SELECT
        group_id,
        discipline_id,
        lesson_type,
        lesson_date::text AS date,
        slot_id,
        teacher_id,
        room_id
      FROM
        timetable.actual_lesson
      WHERE
        term_id = $1
        AND group_id = ANY ($2::bigint[])
    `,
    [p.termId, p.groupIds],
  );
  for (const row of history.rows) {
    if (open.has(slotKey(row.date, row.slot_id))) {
      continue;
    }

    const load = loads.find(
      (l) =>
        l.groupId === row.group_id &&
        l.disciplineId === row.discipline_id &&
        l.lessonType === row.lesson_type,
    );
    if (!load) {
      throw invalid('Прошедшее занятие не связано с текущим планом.');
    }

    fixed.push({
      groupId: row.group_id,
      loadId: load.id,
      teacherId: row.teacher_id,
      roomId: row.room_id,
      date: row.date,
      slotId: row.slot_id,
      pinned: true,
    });
  }

  for (const [key, rows] of first.occupied) {
    if (open.has(key)) {
      first.occupied.set(
        key,
        rows.filter((r) => !contexts.has(r.groupId)),
      );
    }
  }

  const issues = [];
  for (const [groupId, id] of source) {
    const ctx = contexts.get(groupId)!;
    for (const item of await entries(c, id)) {
      if (!item.pinned) {
        continue;
      }

      const load = loads.find((l) => l.id === item.loadId && l.groupId === groupId);
      const room = ctx.rooms.find((r) => r.id === item.roomId);
      if (!load || !room) {
        throw invalid('Проверьте закреплённое назначение.');
      }

      for (const date of expand(ctx.term, item.pattern)) {
        const { slotId, teacherId, roomId, loadId } = item;
        const key = slotKey(date, slotId);
        if (!open.has(key)) {
          if (
            !fixed.some(
              (a) =>
                a.date === date &&
                a.slotId === slotId &&
                a.loadId === loadId &&
                a.teacherId === teacherId &&
                a.roomId === roomId,
            )
          ) {
            issues.push({ code: 'PAST_PIN', date, slotId, loadId });
          }

          continue;
        }

        issues.push(
          ...conflicts(ctx, [date], slotId, room, load.requiredRoomType, {
            id: teacherId,
            disciplineId: load.disciplineId,
          }),
        );
        fixed.push({ groupId, loadId, date, slotId, teacherId, roomId, pinned: true });
        if (!ctx.occupied.has(key)) {
          ctx.occupied.set(key, []);
        }

        ctx.occupied.get(key)!.push({
          groupId,
          date,
          slotId,
          teacherId,
          roomId,
          scheduleId: id,
          entryNo: item.entryNo,
        });
      }
    }
  }

  for (const l of loads) {
    if (fixed.filter((a) => a.loadId === l.id).length > l.pairCount) {
      issues.push({ code: 'FIXED_EXCESS', loadId: l.id });
    }
  }

  if (issues.length) {
    throw Object.assign(new AppError(409, 'PIN_CONFLICT', 'Проверьте закреплённые занятия.'), {
      issues,
    });
  }

  return { contexts, loads, fixed, future, populations };
}

export async function saveDrafts(c: PoolClient, job: Job, assignments: Assignment[]) {
  const source = await sources(c, job.parameters);
  const ids: string[] = [];
  for (const group of job.parameters.groupIds) {
    const result = await c.query(
      `
        INSERT INTO
          timetable.schedule (group_id, term_id, author_id, source_id)
        VALUES
          ($1, $2, $3, $4)
        RETURNING
          schedule_id
      `,
      [group, job.parameters.termId, job.author, source.get(group)],
    );
    const id = result.rows[0].schedule_id;
    ids.push(id);
    const rows = assignments.filter((a) => a.groupId === group);
    if (!rows.length) {
      continue;
    }

    const written = await c.query(
      `
        INSERT INTO
          timetable.schedule_entry (
            schedule_id,
            entry_no,
            load_id,
            teacher_id,
            room_id,
            slot_id,
            discipline_id,
            lesson_type,
            pinned,
            single_date,
            day_of_week,
            week_type
          )
        SELECT
          $1,
          row_number() OVER (
            ORDER BY
              x.date,
              x."slotId"
          ),
          l.load_id,
          x."teacherId",
          x."roomId",
          x."slotId",
          l.discipline_id,
          l.lesson_type,
          x.pinned,
          x.date,
          NULL,
          NULL
        FROM
          jsonb_to_recordset($2::jsonb) x (
            "loadId" bigint,
            "teacherId" bigint,
            "roomId" bigint,
            "slotId" smallint,
            pinned boolean,
            date date
          )
          JOIN timetable.study_load l ON l.load_id = x."loadId"
          AND l.group_id = $3
          AND l.term_id = $4
      `,
      [id, JSON.stringify(rows), group, job.parameters.termId],
    );
    if (written.rowCount !== rows.length) {
      throw invalid('Изменился план группы.');
    }
  }

  return ids;
}
