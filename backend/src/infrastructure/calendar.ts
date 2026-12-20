import type { PoolClient } from 'pg';
import type { UserProfile } from '../../../shared/auth.ts';
import { AppError } from '../domain/errors.ts';
import type { Database } from './database.ts';

export type Period = { from: string; to: string };

export type Filter = Period & {
  scope: 'mine' | 'group' | 'teacher' | 'room';
  groupId?: string;
  facultyId?: string;
  course?: string;
  teacherId?: string;
  roomId?: string;
  buildingId?: string;
  q?: string;
};

export const absent = () => new AppError(404, 'NOT_FOUND', 'Объект не найден.');

export async function semester(client: PoolClient, period: Period) {
  const result = await client.query<{ id: string }>(
    `
      SELECT
        term_id::text id
      FROM
        timetable.academic_term
      WHERE
        starts_on <= $1
        AND $1::date <= $2::date
        AND ends_on >= $2
    `,
    [period.from, period.to],
  );
  if (!result.rows[0]) {
    throw new AppError(422, 'INVALID_PERIOD', 'Выберите период в пределах одного семестра.');
  }

  return result.rows[0].id;
}

// Студент может выбрать свою подгруппу или родительскую группу.
async function groupScope(
  client: PoolClient,
  user: UserProfile,
  requested: string | undefined,
  mine: boolean,
) {
  if (mine && user.role === 'STUDENT') {
    requested = user.groupId ?? undefined;
  }
  if (!requested) {
    return null;
  }
  if (user.role === 'STUDENT') {
    const allowed = await client.query(
      'SELECT FROM timetable.group_tree WHERE root_id = $1 AND member_id = $2',
      [requested, user.groupId],
    );
    if (!allowed.rowCount) {
      throw absent();
    }
  }

  const groups = await client.query<{ id: string }>(
    `
      SELECT
        root_id::text id
      FROM
        timetable.group_tree
      WHERE
        member_id = $1
      UNION
      SELECT
        member_id::text
      FROM
        timetable.group_tree
      WHERE
        root_id = $1
        AND NOT $2::boolean
    `,
    [requested, mine && user.role === 'STUDENT'],
  );
  if (!groups.rowCount) {
    throw absent();
  }

  return groups.rows.map((g) => g.id);
}

export type Position = {
  date: string;
  slotId: number;
  lessonNo: number;
  startTime: string;
  endTime: string;
  teacherId: string;
  teacher: string;
  disciplineId: string;
  discipline: string;
  roomId: string;
  room: string;
  buildingId: string;
  building: string;
  group: string;
  sourceTitle?: string;
  eventKey?: string;
};

type Entry = {
  revision: string;
  id: string;
  groupId: string;
  lessonType: string;
  original: Position;
  current: Position;
  cancelled: boolean;
  changed: boolean;
  matchesOriginal: boolean;
  matchesCurrent: boolean;
};

// Проверяем оба состояния до фильтрации, чтобы показать перенос за пределы периода
// или замену преподавателя в исходной выборке без лишней пары.
const entries = `
  WITH
    positions AS (
      SELECT
        s.revision::text revision,
        o.occurrence_id::text id,
        s.group_id::text AS "groupId",
        o.lesson_type AS "lessonType",
        o.is_cancelled AS cancelled,
        c.change_id IS NOT NULL AS changed,
        v.original,
        v.labels || jsonb_build_object(
          'date',
          v.day,
          'slotId',
          v.slot,
          'teacherId',
          v.teacher::text,
          'disciplineId',
          v.discipline::text,
          'roomId',
          v.room::text,
          'buildingId',
          r.building_id::text,
          'startTime',
          left(v.labels ->> 'startTime', 5),
          'endTime',
          left(v.labels ->> 'endTime', 5)
        ) AS info,
        (
          v.day BETWEEN $3::date AND $4::date
          AND (
            $5::bigint IS NULL
            OR v.teacher = $5
            OR coalesce((v.labels -> 'teacherIds') @> jsonb_build_array($5::bigint), false)
          )
          AND (
            $6::bigint IS NULL
            OR v.room = $6
          )
          AND (
            $7::bigint IS NULL
            OR r.building_id = $7
          )
          AND (
            $8::text = ''
            OR strpos(
              lower(
                concat_ws(
                  ' ',
                  v.labels ->> 'discipline',
                  v.labels ->> 'sourceTitle',
                  CASE WHEN v.labels->'sources' ? 'UMUSession' THEN 'Сессия' END,
                  v.labels ->> 'teacher',
                  v.labels ->> 'group',
                  v.labels ->> 'building',
                  v.labels ->> 'room'
                )
              ),
              lower($8)
            ) > 0
          )
        ) AS matches
      FROM
        timetable.lesson_occurrence o
        JOIN timetable.schedule s USING (schedule_id)
        LEFT JOIN timetable.schedule_change c
          ON (c.schedule_id, c.entry_no, c.lesson_date)
           = (o.schedule_id, o.entry_no, o.original_date)
        CROSS JOIN LATERAL (
          VALUES
            (
              true,
              o.original_date,
              (o.original_data ->> 'slotId')::smallint,
              (o.original_data ->> 'teacherId')::bigint,
              (o.original_data ->> 'disciplineId')::bigint,
              (o.original_data ->> 'roomId')::bigint,
              o.original_data
            ),
            (
              false,
              o.lesson_date,
              o.slot_id,
              o.teacher_id,
              o.discipline_id,
              o.room_id,
              o.display_data
            )
        ) v (original, day, slot, teacher, discipline, room, labels)
        JOIN timetable.room r ON r.room_id = v.room
      WHERE
        s.status = 'PUBLISHED'
        AND (
          $1::bigint IS NULL
          OR s.term_id = $1
        )
        AND (
          $2::bigint[] IS NULL
          OR s.group_id = ANY ($2)
        )
        AND (
          $9::bigint IS NULL
          OR o.occurrence_id = $9
        )
        AND (
          $9 IS NOT NULL
          OR o.lesson_date BETWEEN $3 AND $4
          OR o.original_date BETWEEN $3 AND $4
        )
    )
  SELECT
    a.revision,
    a.id,
    a."groupId",
    a."lessonType",
    a.cancelled,
    a.changed,
    a.info AS original,
    b.info AS current,
    a.matches AS "matchesOriginal",
    b.matches AS "matchesCurrent"
  FROM
    positions a
    JOIN positions b USING (id)
  WHERE
    a.original
    AND NOT b.original
    AND (
      $9 IS NOT NULL
      OR b.matches
      OR (
        a.changed
        AND a.matches
      )
    )
  ORDER BY
    b.info ->> 'date',
    b.info ->> 'startTime',
    b.info ->> 'group',
    a.id::bigint
`;

function detail(row: Entry) {
  const { id, groupId, lessonType, original, current, cancelled } = row;
  return {
    id,
    groupId,
    lessonType,
    original,
    current: cancelled ? null : current,
    cancelled,
    moved: !cancelled && (original.date !== current.date || original.slotId !== current.slotId),
    replaced:
      !cancelled &&
      (original.teacherId !== current.teacherId ||
        original.roomId !== current.roomId ||
        original.disciplineId !== current.disciplineId),
  };
}

export async function calendar(db: Database, user: UserProfile, query: Filter) {
  return db.transaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const term = await semester(client, query);
    const mine = query.scope === 'mine';
    if (mine && !['STUDENT', 'TEACHER'].includes(user.role)) {
      throw new AppError(403, 'FORBIDDEN', 'Выберите группу, преподавателя или аудиторию.');
    }
    if (
      (query.scope === 'group' && !query.groupId) ||
      (query.scope === 'teacher' && !query.teacherId) ||
      (query.scope === 'room' && !query.roomId) ||
      (mine && (query.groupId || query.teacherId))
    ) {
      throw new AppError(400, 'INVALID_SCOPE', 'Проверьте выбранный режим и идентификаторы.');
    }

    let groups = await groupScope(client, user, query.groupId, mine);
    if (query.facultyId || query.course) {
      const selection = await client.query<{ id: string }>(
        `SELECT group_id::text AS id
         FROM timetable.academic_group
         WHERE ($1::bigint IS NULL OR faculty_id = $1)
           AND ($2::smallint IS NULL OR course = $2)
           AND ($3::bigint[] IS NULL OR group_id = ANY($3))`,
        [query.facultyId, query.course, groups],
      );
      groups = selection.rows.map((row) => row.id);
    }
    const teacher = mine && user.role === 'TEACHER' ? user.teacherId : query.teacherId;
    for (const [table, column, value] of [
      ['teacher', 'person_id', teacher],
      ['room', 'room_id', query.roomId],
      ['building', 'building_id', query.buildingId],
    ] as const) {
      if (
        value &&
        !(await client.query(`SELECT FROM timetable.${table} WHERE ${column} = $1`, [value]))
          .rowCount
      ) {
        throw absent();
      }
    }

    const published = await client.query<{ id: string }>(
      `
        SELECT
          group_id::text id
        FROM
          timetable.schedule
        WHERE
          term_id = $1
          AND status = 'PUBLISHED'
          AND (
            $2::bigint[] IS NULL
            OR group_id = ANY ($2)
          )
      `,
      [term, groups],
    );
    const missingGroupIds =
      (mine || query.groupId ? groups : null)?.filter(
        (id) => !published.rows.some((row) => row.id === id),
      ) ?? [];
    const { rows } = await client.query<Entry>(entries, [
      term,
      groups,
      query.from,
      query.to,
      teacher,
      query.roomId,
      query.buildingId,
      query.q?.trim() ?? '',
      null,
    ]);
    const active = rows
      .filter((r) => r.matchesCurrent && !r.cancelled)
      .map((r) => ({
        id: r.id,
        groupId: r.groupId,
        lessonType: r.lessonType,
        ...r.current,
        changed: r.changed,
      }));
    // В расписании преподавателя несколько групп общего потока образуют одну пару.
    const lessons: typeof active = [];
    const streams = new Map<string, (typeof active)[number]>();
    for (const row of active) {
      const key = teacher && row.eventKey;
      const previous = key && streams.get(key);
      if (previous) {
        previous.group += ', ' + row.group;
      } else {
        if (key) {
          streams.set(key, row);
        }
        lessons.push(row);
      }
    }

    const changes = rows
      .filter((r) => r.changed)
      .map((r) => ({
        ...detail(r),
        matchesOriginal: r.matchesOriginal,
        matchesCurrent: r.matchesCurrent && !r.cancelled,
      }));
    const revision = (await client.query('SELECT revision::text FROM timetable.calendar_revision'))
      .rows[0].revision;
    const {
      rows: [labels],
    } = await client.query(
      `
        SELECT
          (
            SELECT
              name
            FROM
              timetable.academic_group
            WHERE
              group_id = $1
          ) AS grp,
          (SELECT name FROM timetable.faculty WHERE faculty_id = $5) AS faculty,
          (
            SELECT
              full_name
            FROM
              timetable.person
            WHERE
              person_id = $2
          ) AS teacher,
          (
            SELECT
              b.name || ' · ' || r.number
            FROM
              timetable.room r
              JOIN timetable.building b USING (building_id)
            WHERE
              r.room_id = $3
          ) AS room,
          (
            SELECT
              name
            FROM
              timetable.building
            WHERE
              building_id = $4
          ) AS building
      `,
      [
        mine ? user.groupId : query.groupId,
        teacher,
        query.roomId,
        query.buildingId,
        query.facultyId,
      ],
    );
    const description = [
      mine && 'Мои занятия',
      labels.faculty,
      query.course && query.course + ' курс',
      labels.grp,
      labels.teacher,
      labels.room && 'Ауд. ' + labels.room,
      labels.building,
      query.q?.trim() && 'Поиск «' + query.q.trim().replace(/\s+/g, ' ') + '»',
    ]
      .filter(Boolean)
      .join(' · ');

    return {
      revision,
      description,
      publicationState: !published.rowCount
        ? 'UNPUBLISHED'
        : missingGroupIds.length
          ? 'PARTIAL'
          : 'PUBLISHED',
      missingGroupIds,
      lessons,
      changes,
      activeCount: lessons.length,
    };
  });
}

// Во всех четырёх ролях можно открыть опубликованную пару из расписания преподавателя или аудитории.
export async function lesson(db: Database, id: string) {
  const row = (await db.query<Entry>(entries, [null, null, null, null, null, null, null, '', id]))
    .rows[0];
  if (!row) {
    throw absent();
  }

  return { data: detail(row), revision: row.revision };
}
