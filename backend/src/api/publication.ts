import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import type { Database } from '../infrastructure/database.ts';
import { compare, fingerprint, review, type Batch } from '../infrastructure/publication.ts';
import { checkId } from '../domain/catalog.ts';
import { AppError } from '../domain/errors.ts';
import { invalid } from '../infrastructure/planning.ts';
import { editLesson, type Change } from '../infrastructure/changes.ts';

const id = { type: 'string', pattern: '^[1-9][0-9]{0,18}$' };
const date = { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' };
const reason = { type: 'string', maxLength: 1000, pattern: '^[^\\u0000]*$' };

const object = (properties: Record<string, object>, required = Object.keys(properties)) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});

const drafts = { type: 'array', minItems: 1, items: object({ id, revision: id }) };

const changeDecisions = {
  type: 'array',
  items: {
    oneOf: [
      object({
        changeId: id,
        action: { const: 'keep' },
        draftId: id,
        entryNo: { type: 'integer', minimum: 1, maximum: 2147483647 },
        originalDate: date,
      }),
      object({ changeId: id, action: { const: 'discard' }, reason }),
    ],
  },
};

const config = { permission: 'publication.manage' } as const;
const changes = { permission: 'changes.manage' } as const;
const root = '/api/v1';
const path = root + '/calendar/lessons/:id/change';

type Params = { id: string };

type Filters = {
  from?: string;
  to?: string;
  groupId?: string;
  actorId?: string;
  action?: string;
  cursor?: string;
};

export function registerPublication(api: FastifyInstance, db: Database) {
  function transaction<T>(req: FastifyRequest, work: (c: PoolClient) => Promise<T>, write = false) {
    return db.transaction(async (c) => {
      if (!write) {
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

        await c.query("SELECT set_config('app.actor_id', $1, true)", [req.auth!.user.id]);
      }

      return work(c);
    });
  }

  api.get<{ Params: Params; Querystring: { otherId: string } }>(
    root + '/schedules/:id/diff',
    { config, schema: { querystring: object({ otherId: id }) } },
    (req) =>
      transaction(req, (c) => compare(c, checkId(req.params.id), checkId(req.query.otherId))),
  );

  api.post<{ Body: Batch }>(
    root + '/publications/validate',
    { config, schema: { body: object({ drafts, changeDecisions }, ['drafts']) } },
    (req) => transaction(req, (c) => review(c, req.auth!.user.id, req.body)),
  );

  api.post<{ Body: Batch & { validationId: string } }>(
    root + '/publications',
    {
      config,
      schema: {
        body: object(
          {
            drafts,
            changeDecisions,
            validationId: { type: 'string', pattern: '^[0-9a-f]{64}$' },
          },
          ['drafts', 'validationId'],
        ),
      },
    },
    async (req, reply) => {
      const actor = req.auth!.user.id,
        key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(key)) {
        throw invalid('Укажите Idempotency-Key.');
      }

      const { validationId, ...batch } = req.body;
      const signature = fingerprint(req.body);
      const result = await transaction(
        req,
        async (c) => {
          const prior = (
            await c.query(
              `
                SELECT
                  fingerprint,
                  result
                FROM
                  timetable.operation_request
                WHERE
                  account_id = $1
                  AND operation = 'publish_reviewed'
                  AND request_key = $2
              `,
              [actor, key],
            )
          ).rows[0];
          if (prior) {
            if (prior.fingerprint !== signature) {
              throw new AppError(409, 'KEY_REUSED', 'Ключ использован с другими данными.');
            }

            return prior.result;
          }

          const report = await review(c, actor, batch);
          if (!report.valid || report.validationId !== validationId) {
            return { code: report.valid ? 'STALE_VALIDATION' : 'PUBLICATION_CONFLICT', ...report };
          }

          return (
            await c.query('SELECT timetable.publish_reviewed ($1, $2, $3, $4, $5, $6) AS result', [
              actor,
              key,
              batch.drafts.map((d) => d.id),
              batch.drafts.map((d) => d.revision),
              JSON.stringify(report.decisions),
              signature,
            ])
          ).rows[0].result;
        },
        true,
      );

      return reply.code(result.code ? 409 : 201).send(result);
    },
  );

  api.put<{ Params: Params; Body: Change }>(
    path,
    {
      config: changes,
      schema: {
        body: {
          oneOf: [
            object({ cancelled: { const: true }, reason }, ['cancelled']),
            object(
              {
                cancelled: { const: false },
                date,
                slotId: { type: 'integer', minimum: 1, maximum: 32767 },
                teacherId: id,
                roomId: id,
                disciplineId: id,
                reason,
              },
              [],
            ),
          ],
        },
      },
    },
    async (req, reply) => {
      const result = await transaction(
        req,
        (c) => editLesson(c, checkId(req.params.id), req.headers['if-match'], req.body),
        true,
      );
      if ('conflicts' in result) {
        return reply.code(409).send(result);
      }

      return reply.header('etag', result.etag).send(result);
    },
  );

  api.delete<{ Params: Params }>(path, { config: changes }, async (req, reply) => {
    const result = await transaction(
      req,
      (c) => editLesson(c, checkId(req.params.id), req.headers['if-match'], null),
      true,
    );
    if ('conflicts' in result) {
      return reply.code(409).send(result);
    }

    return reply.header('etag', result.etag).code(204).send();
  });

  api.get<{ Querystring: Filters }>(
    root + '/audit',
    {
      config: { permission: 'audit.read' },
      schema: {
        querystring: object(
          {
            from: date,
            to: date,
            groupId: id,
            actorId: id,
            action: { type: 'string', pattern: '^[A-Z_]{1,50}$' },
            cursor: id,
          },
          [],
        ),
      },
    },
    async (req) => {
      const f = req.query;
      if (f.from && f.to && f.from > f.to) {
        throw invalid('Проверьте границы периода.');
      }

      for (const v of [f.groupId, f.actorId, f.cursor]) {
        if (v) {
          checkId(v);
        }
      }
      // Восстанавливаем оба состояния занятия по исходным записям и истории изменений.
      // Учитываем первую правку и последнее восстановление.
      const { rows } = await db.query(
        `
          WITH
            page AS (
              SELECT
                *
              FROM
                timetable.audit_event
              WHERE
                (
                  $1::date IS NULL
                  OR happened_at >= ($1::date::timestamp AT TIME ZONE 'Europe/Minsk')
                )
                AND (
                  $2::date IS NULL
                  OR happened_at < (($2::date + 1)::timestamp AT TIME ZONE 'Europe/Minsk')
                )
                AND (
                  $3::bigint IS NULL
                  OR group_id = $3
                )
                AND (
                  $4::bigint IS NULL
                  OR actor_id = $4
                )
                AND (
                  $5::text IS NULL
                  OR action = $5
                )
                AND (
                  $6::bigint IS NULL
                  OR event_id < $6
                )
              ORDER BY
                event_id DESC
              LIMIT
                101
            )
          SELECT
            a.event_id::text id,
            a.happened_at "happenedAt",
            a.actor_id::text "actorId",
            a.action,
            a.group_id::text "groupId",
            a.schedule_id::text "scheduleId",
            sides.data -> 'before' AS before,
            sides.data -> 'after' AS after
          FROM
            page a
            LEFT JOIN timetable.schedule_entry e ON e.schedule_id = a.schedule_id
            AND e.entry_no = coalesce(a.before_data ->> 'entry_no', a.after_data ->> 'entry_no')::int
            CROSS JOIN LATERAL (
              SELECT
                jsonb_object_agg(
                  side,
                  CASE
                    WHEN a.action LIKE 'CHANGE_%' THEN jsonb_build_object(
                      'changeId',
                      coalesce(a.before_data ->> 'change_id', a.after_data ->> 'change_id'),
                      'entryNo',
                      e.entry_no,
                      'originalDate',
                      coalesce(a.before_data ->> 'lesson_date', a.after_data ->> 'lesson_date'),
                      'date',
                      coalesce(
                        v ->> 'new_date',
                        a.before_data ->> 'lesson_date',
                        a.after_data ->> 'lesson_date'
                      ),
                      'slotId',
                      coalesce((v ->> 'new_slot_id')::int, e.slot_id),
                      'teacherId',
                      coalesce(v ->> 'new_teacher_id', e.teacher_id::text),
                      'roomId',
                      coalesce(v ->> 'new_room_id', e.room_id::text),
                      'disciplineId',
                      coalesce(v ->> 'new_discipline_id', e.discipline_id::text),
                      'cancelled',
                      coalesce((v ->> 'is_cancelled')::boolean, false),
                      'reason',
                      v ->> 'reason'
                    )
                    ELSE (
                      SELECT
                        jsonb_object_agg(
                          k,
                          CASE
                            WHEN k LIKE '%_id'
                            OR k = 'revision' THEN to_jsonb(value #>> '{}')
                            ELSE value
                          END
                        )
                      FROM
                        jsonb_each(v) f (k, value)
                    )
                  END
                ) data
              FROM
                (
                  VALUES
                    ('before', a.before_data),
                    ('after', a.after_data)
                ) z (side, v)
            ) sides
          ORDER BY
            a.event_id DESC
        `,
        [f.from, f.to, f.groupId, f.actorId, f.action, f.cursor],
      );

      return { items: rows.slice(0, 100), nextCursor: rows.length > 100 ? rows[99]!.id : null };
    },
  );
}
