import { exportFile } from '../infrastructure/export.ts';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../infrastructure/database.ts';
import {
  absent,
  calendar,
  lesson,
  semester,
  type Period,
  type Filter,
} from '../infrastructure/calendar.ts';
import { checkId } from '../domain/catalog.ts';
import { teacherScope } from '../domain/access.ts';
import { AppError } from '../domain/errors.ts';

const date = { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' };
const id = { type: 'string', pattern: '^[1-9][0-9]{0,18}$' };
const search = { type: 'string', maxLength: 180, pattern: '^[^\\x00]*$' };

const fields = (properties: Record<string, object>, required = Object.keys(properties)) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});

const period = { from: date, to: date };
const read = { permission: 'calendar.read' } as const;
const planning = { permission: 'planning.manage' } as const;
const own = { permission: 'blocks.manage' } as const;
const prefix = '/api/v1';

type Params = { id: string };
type Block = { date: string; slotId: number; reason?: string };

export function registerCalendar(api: FastifyInstance, db: Database) {
  const filters = {
    ...period,
    scope: { enum: ['mine', 'group', 'teacher', 'room'] },
    groupId: id,
    facultyId: id,
    course: { type: 'string', pattern: '^[1-6]$' },
    teacherId: id,
    roomId: id,
    buildingId: id,
    q: search,
  };
  const required = ['from', 'to', 'scope'];

  function validate(query: Filter) {
    for (const [k, v] of Object.entries(query)) {
      if (k.endsWith('Id')) {
        checkId(v);
      }
    }
  }

  api.get<{ Querystring: Filter }>(
    prefix + '/calendar',
    { config: read, schema: { querystring: fields(filters, required) } },
    async (req) => {
      validate(req.query);
      return calendar(db, req.auth!.user, req.query);
    },
  );
  type Export = Filter & { revision: string; format: 'pdf' | 'xlsx' };

  api.get<{ Querystring: Export }>(
    prefix + '/calendar/export',
    {
      config: { permission: 'calendar.export' },
      schema: {
        querystring: fields(
          {
            ...filters,
            revision: { type: 'string', pattern: '^[0-9]{1,19}$' },
            format: { enum: ['pdf', 'xlsx'] },
          },
          [...required, 'revision', 'format'],
        ),
      },
    },
    async (req, reply) => {
      const { revision, format, ...filter } = req.query;
      validate(filter);
      const data = await calendar(db, req.auth!.user, filter);
      if (revision !== data.revision || data.publicationState === 'UNPUBLISHED') {
        throw new AppError(409, 'STALE_EXPORT', 'Расписание изменилось. Обновите календарь.');
      }

      const file = await exportFile(data, filter, format);

      return reply
        .type(
          format === 'pdf'
            ? 'application/pdf'
            : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        )
        .header(
          'Content-Disposition',
          `attachment; filename="schedule-${filter.from}-${filter.to}.${format}"`,
        )
        .send(file);
    },
  );

  api.get<{ Params: Params }>(
    prefix + '/calendar/lessons/:id',
    { config: read },
    async (req, reply) => {
      const row = await lesson(db, checkId(req.params.id));
      reply.header('etag', '"' + row.data.id + '-' + row.revision + '"');

      return row.data;
    },
  );

  // Для фильтров календаря доступны только публичные идентификаторы и названия.
  const lookups = {
    faculties: 'SELECT faculty_id::text id, name label FROM timetable.faculty',
    groups: `
      SELECT
        group_id::text id,
        name label,
        faculty_id::text AS "facultyId",
        course,
        parent_group_id::text AS "parentGroupId"
      FROM
        timetable.academic_group
      WHERE
        ($3::bigint IS NULL
        OR group_id IN (
          SELECT
            root_id
          FROM
            timetable.group_tree
          WHERE
            member_id = $3
        ))
        AND ($4::bigint IS NULL OR faculty_id = $4)
        AND ($5::smallint IS NULL OR course = $5)
    `,
    teachers: `
        SELECT
          person_id::text id,
          full_name label
        FROM
          timetable.teacher
          JOIN timetable.person USING (person_id)
      `,
    buildings: 'SELECT building_id::text id, name label FROM timetable.building',
    rooms: `
      SELECT
        room_id::text id,
        b.name || ' · ' || r.number label,
        building_id::text AS "buildingId"
      FROM
        timetable.room r
        JOIN timetable.building b USING (building_id)
    `,
    terms: `
      SELECT
        term_id::text id,
        academic_year || ' · ' || semester label,
        starts_on::text AS "startsOn",
        ends_on::text AS "endsOn"
      FROM
        timetable.academic_term
    `,
    'time-slots': `
      SELECT
        slot_id::text id,
        lesson_no::text label,
        to_char(start_time, 'HH24:MI') AS "startTime",
        to_char(end_time, 'HH24:MI') AS "endTime"
      FROM
        timetable.time_slot
    `,
    disciplines: 'SELECT discipline_id::text id, name label FROM timetable.discipline',
  };
  for (const [resource, sql] of Object.entries(lookups)) {
    api.get<{
      Querystring: {
        q?: string;
        cursor?: string;
        limit?: string;
        facultyId?: string;
        course?: string;
      };
    }>(
      prefix + '/lookups/' + resource,
      {
        config: read,
        schema: {
          querystring: fields(
            {
              q: search,
              cursor: id,
              limit: { type: 'string', pattern: '^([1-9][0-9]?|100)$' },
              ...(resource === 'groups' ? { facultyId: id, course: filters.course } : {}),
            },
            [],
          ),
        },
      },
      async (req) => {
        const { q = '', cursor } = req.query;
        const limit = Number(req.query.limit ?? 30);
        const user = req.auth!.user;
        const args: unknown[] = [q, cursor ? checkId(cursor) : '0'];
        if (resource === 'groups') {
          args.push(
            user.role === 'STUDENT' ? user.groupId : null,
            req.query.facultyId && checkId(req.query.facultyId),
            req.query.course,
          );
        }

        const { rows } = await db.query(
          `SELECT * FROM (${sql}) x WHERE strpos(lower(label),lower($1))>0
          AND id::bigint>$2::bigint ORDER BY id::bigint LIMIT $${args.length + 1}`,
          [...args, limit + 1],
        );

        return {
          items: rows.slice(0, limit),
          nextCursor: rows.length > limit ? rows[limit - 1]!.id : null,
        };
      },
    );
  }

  for (const personal of [true, false]) {
    const path = prefix + (personal ? '/me' : '/teachers/:id');

    api.get<{ Params: Params; Querystring: Period }>(
      path + '/workload',
      {
        config: personal ? { permission: 'workload.read' } : planning,
        schema: { querystring: fields(period) },
      },
      async (req) => {
        const user = req.auth!.user;
        if (personal && user.role !== 'TEACHER') {
          throw new AppError(403, 'FORBIDDEN', 'Требуется роль преподавателя.');
        }

        const { teacherId } = teacherScope(
          user,
          personal ? user.teacherId! : req.params.id,
          'workload',
        );

        return db.transaction(async (client) => {
          await semester(client, req.query);
          if (
            !(await client.query('SELECT FROM timetable.teacher WHERE person_id = $1', [teacherId]))
              .rowCount
          ) {
            throw absent();
          }

          const { rows } = await client.query<{ count: number }>(
            `
              SELECT
                a.discipline_id::text AS "disciplineId",
                d.name discipline,
                a.group_id::text AS "groupId",
                a.groups AS "group",
                a.lesson_type AS "lessonType",
                count(*)::int AS count
              FROM
                timetable.teacher_lesson a
                JOIN timetable.discipline d USING (discipline_id)
              WHERE
                teacher_id = $1
                AND lesson_date BETWEEN $2 AND $3
              GROUP BY
                a.discipline_id,
                d.name,
                a.group_id,
                a.groups,
                a.lesson_type
              ORDER BY
                d.name,
                a.groups,
                a.lesson_type
            `,
            [teacherId, req.query.from, req.query.to],
          );

          return { teacherId, items: rows, total: rows.reduce((sum, r) => sum + r.count, 0) };
        });
      },
    );

    api.get<{ Params: Params; Querystring: Period }>(
      path + '/blocks',
      {
        config: personal ? own : planning,
        schema: { querystring: fields(period) },
      },
      async (req) => {
        const user = req.auth!.user;
        const scope = teacherScope(user, personal ? user.teacherId! : req.params.id, 'read');

        return db.transaction(async (client) => {
          await semester(client, req.query);
          if (
            !(
              await client.query('SELECT FROM timetable.teacher WHERE person_id = $1', [
                scope.teacherId,
              ])
            ).rowCount
          ) {
            throw absent();
          }

          const { rows } = await client.query(
            `
              SELECT
                block_id::text id,
                block_date::text date,
                slot_id AS "slotId" ${scope.includeReason ? ',reason, chr(34)||xmin::text||chr(34) AS etag' : ''}
              FROM
                timetable.teacher_block
              WHERE
                teacher_id = $1
                AND block_date BETWEEN $2 AND $3
              ORDER BY
                block_date,
                slot_id
            `,
            [scope.teacherId, req.query.from, req.query.to],
          );

          return { items: rows };
        });
      },
    );
  }

  api.post<{ Body: Block }>(
    prefix + '/me/blocks',
    {
      config: own,
      schema: {
        body: fields(
          {
            date,
            slotId: { type: 'integer', minimum: 1, maximum: 32767 },
            reason: { type: 'string', maxLength: 500, pattern: '^[^\\x00]*$' },
          },
          ['date', 'slotId'],
        ),
      },
    },
    async (req, reply) => {
      const { user, tokenHash } = req.auth!;
      const { date: day, slotId, reason } = req.body;
      const block = await db.transaction(async (client) => {
        await lockTeacher(client, user.personId, tokenHash);
        await semester(client, { from: day, to: day });
        const slot = await client.query(
          `
            SELECT
              ts.lesson_no,
              g.name
            FROM
              timetable.time_slot ts
              LEFT JOIN timetable.lesson_teacher a ON a.slot_id = ts.slot_id
              AND a.teacher_id = $1
              AND a.lesson_date = $2
              LEFT JOIN timetable.academic_group g ON g.group_id = a.group_id
            WHERE
              ts.slot_id = $3
              AND extract(
                isodow
                FROM
                  $2::date
              ) <> 7
          `,
          [user.personId, day, slotId],
        );
        if (!slot.rowCount) {
          throw new AppError(422, 'OUTSIDE_CALENDAR', 'Выберите учебный день и существующую пару.');
        }

        const clash = slot.rows[0];
        if (clash.name != null) {
          throw new AppError(
            409,
            'TEACHER_BUSY',
            `${day}, пара ${clash.lesson_no} занята у группы ${clash.name}. Обратитесь к диспетчеру.`,
          );
        }

        const result = await client.query(
          `
            INSERT INTO
              timetable.teacher_block (teacher_id, block_date, slot_id, reason)
            VALUES
              ($1, $2, $3, $4)
            RETURNING
              block_id::text id,
              block_date::text date,
              slot_id AS "slotId",
              reason,
              xmin::text version
          `,
          [user.personId, day, slotId, reason?.trim() || null],
        );

        return result.rows[0];
      });
      const { version, ...data } = block;

      return reply
        .code(201)
        .header('etag', '"' + version + '"')
        .send(data);
    },
  );

  api.delete<{ Params: Params }>(prefix + '/me/blocks/:id', { config: own }, async (req, reply) => {
    const { user, tokenHash } = req.auth!;
    const id = checkId(req.params.id);
    await db.transaction(async (client) => {
      await lockTeacher(client, user.personId, tokenHash);
      const params = [id, user.personId];
      const result = await client.query(
        `
          SELECT
            xmin::text version
          FROM
            timetable.teacher_block
          WHERE
            block_id = $1
            AND teacher_id = $2
          FOR UPDATE
        `,
        params,
      );
      if (!result.rowCount) {
        throw absent();
      }

      const tag = req.headers['if-match'];
      if (!tag) {
        throw new AppError(428, 'VERSION_REQUIRED', 'Передайте If-Match.');
      }
      if (tag !== '"' + result.rows[0].version + '"') {
        throw new AppError(412, 'STALE_VERSION', 'Обновите список ограничений.');
      }

      await client.query(
        'DELETE FROM timetable.teacher_block WHERE block_id = $1 AND teacher_id = $2',
        params,
      );
    });

    return reply.code(204).send();
  });

  api.get<{ Querystring: { date: string; slotId: string; disciplineId: string } }>(
    prefix + '/availability/teachers',
    { config: planning, schema: { querystring: fields({ date, slotId: id, disciplineId: id }) } },
    async (req) => {
      const { date: day, slotId, disciplineId } = req.query;
      return db.transaction(async (client) => {
        await semester(client, { from: day, to: day });
        const valid = await client.query(
          `
            SELECT
            FROM
              timetable.time_slot,
              timetable.discipline
            WHERE
              slot_id = $1
              AND discipline_id = $2
              AND extract(
                isodow
                FROM
                  $3::date
              ) <> 7
          `,
          [checkId(slotId, true), checkId(disciplineId), day],
        );
        if (!valid.rowCount) {
          throw new AppError(422, 'INVALID_SELECTION', 'Проверьте день, пару и дисциплину.');
        }

        const { rows } = await client.query(
          `
            SELECT
              td.teacher_id::text AS "teacherId",
              p.full_name AS teacher,
              CASE
                WHEN b.block_id IS NOT NULL THEN 'BLOCKED'
                WHEN r.occurrence_id IS NOT NULL THEN 'BUSY'
                ELSE 'AVAILABLE'
              END AS status
            FROM
              timetable.teacher_discipline td
              JOIN timetable.person p ON p.person_id = td.teacher_id
              LEFT JOIN timetable.teacher_block b ON b.teacher_id = td.teacher_id
              AND b.block_date = $1
              AND b.slot_id = $2
              LEFT JOIN timetable.lesson_reservation r ON r.resource_kind = 'teacher'
              AND r.resource_id = td.teacher_id
              AND r.lesson_date = $1
              AND r.slot_id = $2
            WHERE
              td.discipline_id = $3
            ORDER BY
              p.full_name,
              td.teacher_id
          `,
          [day, slotId, disciplineId],
        );

        return { items: rows };
      });
    },
  );
}

async function lockTeacher(client: import('pg').PoolClient, person: string, token: Buffer) {
  await client.query('SELECT pg_advisory_xact_lock(134, 16)');
  const active = await client.query(
    `
      SELECT
      FROM
        timetable.user_session u
        JOIN timetable.user_account a USING (account_id)
      WHERE
        u.token_hash = $1
        AND a.person_id = $2
        AND a.role = 'TEACHER'
        AND a.is_active
        AND NOT a.must_change_password
        AND u.revoked_at IS NULL
        AND u.expires_at > clock_timestamp()
    `,
    [token, person],
  );
  if (!active.rowCount) {
    throw new AppError(401, 'UNAUTHENTICATED', 'Требуется повторный вход.');
  }
}
