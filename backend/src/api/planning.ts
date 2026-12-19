import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { PoolClient } from 'pg';
import type { Database } from '../infrastructure/database.ts';
import {
  balance,
  context,
  draft,
  entries,
  inspect,
  invalid,
  load,
  loadFields,
  match,
  missing,
  schedule,
  scheduleFields,
  tag,
  type Schedule,
} from '../infrastructure/planning.ts';
import { checkId } from '../domain/catalog.ts';
import { CalendarViolation } from '../domain/calendar.ts';
import { AppError } from '../domain/errors.ts';
import { conflicts, expand, type Entry, type Load } from '../domain/planning.ts';

const id = { type: 'string', pattern: '^[1-9][0-9]{0,18}$' };
const day = { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' };
const types = ['LECTURE', 'LAB', 'COMPUTER', 'GENERAL', 'SPORT'];

const object = (properties: Record<string, object>, required = Object.keys(properties)) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});

const pattern = {
  oneOf: [
    object({ kind: { const: 'once' }, date: day }),
    object({
      kind: { const: 'weekly' },
      dayOfWeek: { type: 'integer', minimum: 1, maximum: 6 },
      weekType: { enum: ['ALL', 'ODD', 'EVEN'] },
    }),
  ],
};

const planFields = {
  groupId: id,
  termId: id,
  disciplineId: id,
  lessonType: { enum: ['LECTURE', 'PRACTICE', 'LAB', 'SEMINAR', 'CONSULTATION', 'EXAM', 'CREDIT'] },
  pairCount: { type: 'integer', minimum: 1, maximum: 2147483647 },
  requiredRoomType: { enum: [...types, null] },
};

const entryFields = {
  loadId: id,
  teacherId: id,
  roomId: id,
  slotId: { type: 'integer', minimum: 1, maximum: 32767 },
  pattern,
  pinned: { type: 'boolean' },
};

const config = { permission: 'planning.manage' } as const;
const root = '/api/v1';
const plans = root + '/loads';
const versions = root + '/schedules';
const batch = { type: 'string', pattern: '^[1-9][0-9]*(,[1-9][0-9]*)*$', maxLength: 1000 };

type Params = { id: string; entryNo: string };
type Selection = { groupId?: string; termId?: string; status?: string };
type Plan = Omit<Load, 'id'>;
type Query = { draftIds?: string };
type Edit = { Params: Params; Body: Partial<Entry>; Querystring: Query };

type Search = Query & {
  scheduleId?: string;
  groupId: string;
  termId?: string;
  slotId: string;
  dates: string;
  loadId?: string;
  entryNo?: string;
  buildingId?: string;
  roomType?: string;
  teacherId?: string;
};

function validateIds(data: object) {
  for (const [k, v] of Object.entries(data)) {
    if (k.endsWith('Id') && typeof v === 'string') {
      checkId(v);
    }
  }
}

function numberOf(raw: string) {
  if (!/^[1-9]\d{0,9}$/.test(raw) || Number(raw) > 2147483647) {
    throw invalid('Некорректный номер строки.');
  }

  return Number(raw);
}

function selected(id: string | undefined, extra?: string) {
  const ids = new Set(extra?.split(',').map((v) => checkId(v)) ?? []);
  if (id) {
    ids.add(id);
  }

  return [...ids];
}

function version(reply: FastifyReply, s: Schedule) {
  reply.header('etag', tag(s.id, s.revision));
  return s;
}

async function editable(c: PoolClient, req: FastifyRequest, id: string) {
  const s = await schedule(c, checkId(id));
  draft(s);
  match(req.headers['if-match'], tag(id, s.revision));

  return s;
}

export function registerPlanning(api: FastifyInstance, db: Database) {
  function transaction<T>(req: FastifyRequest, work: (c: PoolClient) => Promise<T>) {
    return db.transaction(async (c) => {
      if (req.method === 'GET' || req.method === 'HEAD') {
        await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      } else {
        await c.query('SELECT pg_advisory_xact_lock(134, 16)');
        const actor = await c.query(
          `
            SELECT
            FROM
              timetable.user_session u
              JOIN timetable.user_account a USING (account_id)
            WHERE
              token_hash = $1
              AND revoked_at IS NULL
              AND expires_at > clock_timestamp()
              AND is_active
              AND role = 'DISPATCHER'
              AND NOT must_change_password
              AND a.account_id = $2
          `,
          [req.auth!.tokenHash, req.auth!.user.id],
        );
        if (!actor.rowCount) {
          throw new AppError(401, 'UNAUTHENTICATED', 'Требуется повторный вход.');
        }
      }

      return work(c);
    });
  }

  api.get<{ Querystring: Selection }>(
    plans,
    { config, schema: { querystring: object({ groupId: id, termId: id }, []) } },
    async (req) => {
      validateIds(req.query);
      const result = await db.query(
        `
          SELECT
            ${loadFields}
          FROM
            timetable.study_load
          WHERE
            (
              $1::bigint IS NULL
              OR group_id = $1
            )
            AND (
              $2::bigint IS NULL
              OR term_id = $2
            )
          ORDER BY
            load_id
        `,
        [req.query.groupId, req.query.termId],
      );

      return { items: result.rows };
    },
  );

  api.get<{ Params: Params }>(plans + '/:id', { config }, async (req, reply) =>
    transaction(req, async (c) => {
      const row = await load(c, checkId(req.params.id));
      reply.header('etag', tag(row.id, row.version));

      return row;
    }),
  );

  api.post<{ Body: Plan }>(
    plans,
    {
      config,
      schema: {
        body: object(planFields, ['groupId', 'termId', 'disciplineId', 'lessonType', 'pairCount']),
      },
    },
    async (req, reply) =>
      transaction(req, async (c) => {
        const b = req.body;
        validateIds(b);
        const row = (
          await c.query(
            `
              INSERT INTO
                timetable.study_load (
                  group_id,
                  term_id,
                  discipline_id,
                  lesson_type,
                  pair_count,
                  required_room_type
                )
              VALUES
                ($1, $2, $3, $4, $5, $6)
              RETURNING
                ${loadFields}
            `,
            [b.groupId, b.termId, b.disciplineId, b.lessonType, b.pairCount, b.requiredRoomType],
          )
        ).rows[0];
        reply.code(201).header('etag', tag(row.id, row.version));

        return row;
      }),
  );

  api.patch<{ Params: Params; Body: Partial<Plan> }>(
    plans + '/:id',
    { config, schema: { body: { ...object(planFields, []), minProperties: 1 } } },
    async (req, reply) =>
      transaction(req, async (c) => {
        const prev = await load(c, checkId(req.params.id));
        match(req.headers['if-match'], tag(prev.id, prev.version));
        validateIds(req.body);
        const b = { ...prev, ...req.body };
        if (
          b.groupId !== prev.groupId ||
          b.termId !== prev.termId ||
          b.disciplineId !== prev.disciplineId ||
          b.lessonType !== prev.lessonType
        ) {
          const used = await c.query(
            'SELECT FROM timetable.schedule_entry WHERE load_id = $1 LIMIT 1',
            [prev.id],
          );
          if (used.rowCount) {
            throw new AppError(409, 'LOAD_IN_USE', 'Сначала переназначьте занятия этой строки.');
          }
        }

        const row = (
          await c.query(
            `
              UPDATE timetable.study_load
              SET
                group_id = $1,
                term_id = $2,
                discipline_id = $3,
                lesson_type = $4,
                pair_count = $5,
                required_room_type = $6
              WHERE
                load_id = $7
              RETURNING
                ${loadFields}
            `,
            [
              b.groupId,
              b.termId,
              b.disciplineId,
              b.lessonType,
              b.pairCount,
              b.requiredRoomType,
              prev.id,
            ],
          )
        ).rows[0];
        reply.header('etag', tag(row.id, row.version));

        return row;
      }),
  );

  api.delete<{ Params: Params }>(plans + '/:id', { config }, async (req, reply) => {
    await transaction(req, async (c) => {
      const row = await load(c, checkId(req.params.id));
      match(req.headers['if-match'], tag(row.id, row.version));
      await c.query('DELETE FROM timetable.study_load WHERE load_id = $1', [row.id]);
    });
    return reply.code(204).send();
  });

  api.get<{ Querystring: { scheduleId: string } }>(
    plans + '/summary',
    { config, schema: { querystring: object({ scheduleId: id }) } },
    async (req) =>
      transaction(req, async (c) => balance(c, await schedule(c, checkId(req.query.scheduleId)))),
  );

  api.get<{ Querystring: Selection }>(
    versions,
    {
      config,
      schema: {
        querystring: object(
          { groupId: id, termId: id, status: { enum: ['DRAFT', 'PUBLISHED', 'ARCHIVED'] } },
          [],
        ),
      },
    },
    async (req) => {
      validateIds(req.query);
      const result = await db.query(
        `
          SELECT
            ${scheduleFields}
          FROM
            timetable.schedule
          WHERE
            (
              $1::bigint IS NULL
              OR group_id = $1
            )
            AND (
              $2::bigint IS NULL
              OR term_id = $2
            )
            AND (
              $3::text IS NULL
              OR status::text = $3
            )
          ORDER BY
            schedule_id DESC
        `,
        [req.query.groupId, req.query.termId, req.query.status],
      );

      return { items: result.rows };
    },
  );

  api.post<{ Body: { groupId: string; termId: string; sourceId?: string } }>(
    versions,
    {
      config,
      schema: { body: object({ groupId: id, termId: id, sourceId: id }, ['groupId', 'termId']) },
    },
    async (req, reply) =>
      transaction(req, async (c) => {
        validateIds(req.body);
        const { groupId, termId, sourceId } = req.body;
        if (sourceId) {
          const source = await schedule(c, sourceId);
          if (source.groupId !== groupId || source.termId !== termId) {
            throw invalid('Источник должен относиться к той же группе и семестру.');
          }
        }

        const created = (
          await c.query(
            `
              INSERT INTO
                timetable.schedule (group_id, term_id, author_id, source_id)
              VALUES
                ($1, $2, $3, $4)
              RETURNING
                schedule_id::text id
            `,
            [groupId, termId, req.auth!.user.id, sourceId],
          )
        ).rows[0];
        // Если серия пересекает границу прошлого и будущего, разделяем её только в копии.
        // Так можно редактировать будущие занятия, сохраняя историю.
        if (sourceId) {
          await c.query(
            `
              WITH
                mixed AS (
                  SELECT
                    o.entry_no
                  FROM
                    timetable.lesson_occurrence o
                    JOIN timetable.schedule s USING (schedule_id)
                    JOIN timetable.time_slot t USING (slot_id)
                  WHERE
                    s.status = 'PUBLISHED'
                    AND o.schedule_id = $2
                  GROUP BY
                    o.entry_no
                  HAVING
                    min(o.lesson_date + t.start_time) <= (statement_timestamp() AT TIME ZONE 'Europe/Minsk')
                    AND max(o.lesson_date + t.start_time) > (statement_timestamp() AT TIME ZONE 'Europe/Minsk')
                ),
                copies AS (
                  SELECT
                    e.*,
                    x.original_date,
                    row_number() OVER (
                      PARTITION BY
                        e.entry_no
                      ORDER BY
                        x.original_date
                    ) AS seq
                  FROM
                    timetable.schedule_entry e
                    LEFT JOIN mixed m USING (entry_no)
                    LEFT JOIN timetable.expanded_entry x ON x.schedule_id = e.schedule_id
                    AND x.entry_no = m.entry_no
                  WHERE
                    e.schedule_id = $2
                )
              INSERT INTO
                timetable.schedule_entry (
                  schedule_id,
                  entry_no,
                  load_id,
                  day_of_week,
                  week_type,
                  single_date,
                  slot_id,
                  discipline_id,
                  teacher_id,
                  room_id,
                  lesson_type,
                  pinned
                )
              SELECT
                $1,
                CASE
                  WHEN seq = 1 THEN entry_no
                  ELSE max(entry_no) OVER () + row_number() OVER (
                    ORDER BY
                      entry_no,
                      original_date
                  )
                END,
                load_id,
                CASE
                  WHEN original_date IS NULL THEN day_of_week
                END,
                CASE
                  WHEN original_date IS NULL THEN week_type
                END,
                coalesce(original_date, single_date),
                slot_id,
                discipline_id,
                teacher_id,
                room_id,
                lesson_type,
                pinned
              FROM
                copies
            `,
            [created.id, sourceId],
          );
        }

        return version(reply.code(201), await schedule(c, created.id));
      }),
  );

  api.get<{ Params: Params; Querystring: Query }>(
    versions + '/:id',
    { config, schema: { querystring: object({ draftIds: batch }, []) } },
    async (req, reply) =>
      transaction(req, async (c) => {
        const s = await schedule(c, checkId(req.params.id));
        const items = await entries(c, s.id);
        const summary = await balance(c, s);
        version(reply, s);
        if (s.status !== 'DRAFT') {
          return { ...s, entries: items, summary };
        }

        const ctx = await context(c, s.termId, s.groupId, selected(s.id, req.query.draftIds));
        const loads = await c.query<Load>(
          `
            SELECT
              ${loadFields}
            FROM
              timetable.study_load
            WHERE
              group_id = $1
              AND term_id = $2
          `,
          [s.groupId, s.termId],
        );
        const byId = new Map(loads.rows.map((l) => [l.id, l]));

        return {
          ...s,
          summary,
          entries: items.map((item) => {
            const plan = byId.get(item.loadId);
            if (!plan) {
              throw invalid('Проверьте связь с нагрузкой.');
            }
            // После сокращения семестра часть занятий может оказаться за его пределами.
            // Оставляем их доступными диспетчеру для исправления или удаления.
            try {
              return { ...item, ...inspect(ctx, s, item, plan) };
            } catch (error) {
              if (
                !(error instanceof CalendarViolation) &&
                !(error instanceof AppError && error.code === 'NO_DATES')
              ) {
                throw error;
              }

              return {
                ...item,
                dates: [],
                conflicts: [
                  {
                    code: error instanceof CalendarViolation ? error.detail.code : error.code,
                    field: 'pattern',
                    slotId: item.slotId,
                    action: 'Измените дату или повторение занятия.',
                  },
                ],
              };
            }
          }),
        };
      }),
  );

  api.delete<{ Params: Params }>(versions + '/:id', { config }, async (req, reply) => {
    await transaction(req, async (c) => {
      const s = await editable(c, req, req.params.id);
      await c.query('DELETE FROM timetable.schedule WHERE schedule_id = $1', [s.id]);
    });
    return reply.code(204).send();
  });

  for (const method of ['POST', 'PATCH', 'DELETE'] as const) {
    const create = method === 'POST';
    const url = versions + '/:id/entries' + (create ? '' : '/:entryNo');
    api.route<Edit>({
      method,
      url,
      config,
      schema: {
        querystring: object({ draftIds: batch }, []),
        ...(method === 'DELETE'
          ? {}
          : {
              body: {
                ...object(
                  entryFields,
                  create ? ['loadId', 'teacherId', 'roomId', 'slotId', 'pattern'] : [],
                ),
                minProperties: 1,
              },
            }),
      },
      handler: async (req, reply) => {
        const result = await transaction(req, async (c) => {
          const s = await editable(c, req, req.params.id);
          const existing = await entries(c, s.id);
          const no = create ? (existing.at(-1)?.entryNo ?? 0) + 1 : numberOf(req.params.entryNo);
          const old = existing.find((e) => e.entryNo === no);
          if (!create && !old) {
            throw missing();
          }
          if (old && (method === 'DELETE' || Object.keys(req.body).some((k) => k !== 'pinned'))) {
            const history = await c.query(
              `
                SELECT
                FROM
                  timetable.expanded_entry e
                  JOIN timetable.time_slot t USING (slot_id)
                  JOIN timetable.schedule published USING (group_id, term_id)
                WHERE
                  e.schedule_id = $1
                  AND e.entry_no = $2
                  AND published.status = 'PUBLISHED'
                  AND e.original_date + t.start_time <= (clock_timestamp() AT TIME ZONE 'Europe/Minsk')
                  AND EXISTS (
                    SELECT
                    FROM
                      timetable.lesson_occurrence o
                    WHERE
                      o.schedule_id = published.schedule_id
                      AND (o.lesson_date, o.slot_id) = (e.original_date, e.slot_id)
                  )
                LIMIT
                  1
              `,
              [s.id, no],
            );
            if (history.rowCount) {
              throw new AppError(
                409,
                'PAST_LESSON',
                'Сохраните прошедшие занятия. Измените только будущие даты.',
              );
            }
          }
          if (method === 'DELETE') {
            await c.query(
              'DELETE FROM timetable.schedule_entry WHERE schedule_id = $1 AND entry_no = $2',
              [s.id, no],
            );
            return { schedule: await schedule(c, s.id), item: null };
          }

          validateIds(req.body);
          const item = { pinned: false, ...old, ...req.body, entryNo: no } as Entry;
          const plan = await load(c, item.loadId);
          const ctx = await context(c, s.termId, s.groupId, selected(s.id, req.query.draftIds));
          const checked = inspect(ctx, s, item, plan);
          if (checked.conflicts.length) {
            return { conflicts: checked.conflicts };
          }

          const p = item.pattern;
          const args = [
            s.id,
            no,
            item.loadId,
            item.teacherId,
            item.roomId,
            item.slotId,
            item.pinned,
            plan.disciplineId,
            plan.lessonType,
            p.kind === 'once' ? p.date : null,
            p.kind === 'weekly' ? p.dayOfWeek : null,
            p.kind === 'weekly' ? p.weekType : null,
          ];
          await c.query(
            create
              ? `
                INSERT INTO
                  timetable.schedule_entry (
                    schedule_id,
                    entry_no,
                    load_id,
                    teacher_id,
                    room_id,
                    slot_id,
                    pinned,
                    discipline_id,
                    lesson_type,
                    single_date,
                    day_of_week,
                    week_type
                  )
                VALUES
                  ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
              `
              : `
                UPDATE timetable.schedule_entry
                SET
                  load_id = $3,
                  teacher_id = $4,
                  room_id = $5,
                  slot_id = $6,
                  pinned = $7,
                  discipline_id = $8,
                  lesson_type = $9,
                  single_date = $10,
                  day_of_week = $11,
                  week_type = $12
                WHERE
                  schedule_id = $1
                  AND entry_no = $2
              `,
            args,
          );

          return { schedule: await schedule(c, s.id), item: { ...item, dates: checked.dates } };
        });
        if (result.conflicts) {
          return reply.code(409).send({ ...result.conflicts[0], conflicts: result.conflicts });
        }

        version(reply, result.schedule);
        if (!result.item) {
          return reply.code(204).send();
        }

        return reply
          .code(create ? 201 : 200)
          .send({ ...result.item, revision: result.schedule.revision });
      },
    });
  }

  api.get<{ Querystring: Search }>(
    root + '/availability/rooms',
    {
      config,
      schema: {
        querystring: object(
          {
            scheduleId: id,
            groupId: id,
            termId: id,
            slotId: id,
            dates: { type: 'string', maxLength: 2100 },
            draftIds: batch,
            loadId: id,
            entryNo: id,
            buildingId: id,
            roomType: { enum: types },
            teacherId: id,
          },
          ['groupId', 'slotId', 'dates'],
        ),
      },
    },
    async (req) =>
      transaction(req, async (c) => {
        const q = req.query;
        validateIds(q);
        const slot = Number(checkId(q.slotId, true));
        const s = q.scheduleId ? await schedule(c, q.scheduleId) : null;
        if (s) {
          draft(s);
        }

        const plan = q.loadId ? await load(c, q.loadId) : null;
        const requested = [...new Set(q.dates.split(','))];
        if (requested.some((d) => !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(d))) {
          throw invalid('Укажите даты в формате YYYY-MM-DD.');
        }

        const term: string | undefined =
          s?.termId ??
          plan?.termId ??
          q.termId ??
          (
            await c.query(
              `
                SELECT
                  term_id::text id
                FROM
                  timetable.academic_term
                WHERE
                  $1::date BETWEEN starts_on AND ends_on
              `,
              [requested[0]],
            )
          ).rows[0]?.id;
        if (
          !term ||
          [s, plan].some((row) => row && (row.groupId !== q.groupId || row.termId !== term)) ||
          (q.termId && q.termId !== term) ||
          (q.teacherId && !plan)
        ) {
          throw invalid('Проверьте группу, семестр и строку нагрузки.');
        }

        const ctx = await context(c, term, q.groupId, selected(s?.id, q.draftIds));
        if (!ctx.slots.has(slot)) {
          throw invalid('Выберите существующую пару.');
        }

        const dates = requested.map((date) => expand(ctx.term, { kind: 'once', date })[0]!);
        let exclude: { scheduleId: string; entryNo: number } | undefined;
        if (q.entryNo) {
          const entryNo = numberOf(q.entryNo);
          if (!s || !(await entries(c, s.id)).some((e) => e.entryNo === entryNo)) {
            throw missing();
          }

          exclude = { scheduleId: s.id, entryNo };
        }

        const teacher =
          q.teacherId && plan ? { id: q.teacherId, disciplineId: plan.disciplineId } : undefined;
        const items = ctx.rooms
          .filter(
            (r) =>
              (!q.buildingId || q.buildingId === r.buildingId) &&
              (!q.roomType || q.roomType === r.roomType),
          )
          .map((room) => {
            const issues = conflicts(
              ctx,
              dates,
              slot,
              room,
              plan?.requiredRoomType ?? null,
              teacher,
              exclude,
            );
            return { ...room, available: !issues.length, conflicts: issues };
          });

        return {
          students: ctx.students,
          items,
          freeRoomIds: items.filter((i) => i.available).map((i) => i.id),
        };
      }),
  );
}
