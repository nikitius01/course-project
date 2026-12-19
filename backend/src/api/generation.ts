import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import type { Database } from '../infrastructure/database.ts';
import { columns, revision, saveDrafts, sources, type Job } from '../infrastructure/generation.ts';
import type { Assignment, Parameters } from '../domain/generation.ts';
import { invalid, missing } from '../infrastructure/planning.ts';
import { checkId } from '../domain/catalog.ts';
import { AppError } from '../domain/errors.ts';

const root = '/api/v1/generations';
const config = { permission: 'generation.manage' } as const;
const id = { type: 'string', pattern: '^[1-9][0-9]{0,18}$' };
const ids = { type: 'array', items: id, uniqueItems: true };

const body = {
  type: 'object',
  additionalProperties: false,
  required: ['termId', 'groupIds'],
  properties: {
    termId: id,
    groupIds: { ...ids, minItems: 1 },
    sourceDraftIds: ids,
    timeLimitMs: { type: 'integer', minimum: 1, maximum: 120000 },
  },
};

type Route = { Params: { id: string } };

function visible(job: Job) {
  const { id, status, progress, revision, stale, cancel, result } = job;
  const { pending, ...summary } = result ?? {};

  return {
    jobId: id,
    status,
    progress,
    revision,
    stale,
    cancelRequested: cancel,
    decisionRequired: Array.isArray(pending),
    result: result ? summary : null,
  };
}

async function find(c: PoolClient, req: FastifyRequest<Route>, lock = false) {
  const j = (
    await c.query<Job>(
      `
        SELECT
          ${columns}
        FROM
          timetable.generation_job
        WHERE
          job_id = $1
          AND author_id = $2 ${lock ? 'FOR UPDATE' : ''}
      `,
      [checkId(req.params.id), req.auth!.user.id],
    )
  ).rows[0];
  if (!j) {
    throw missing();
  }

  return j;
}

export function registerGeneration(api: FastifyInstance, db: Database) {
  function write(req: FastifyRequest, work: (c: PoolClient) => Promise<Job>) {
    return db.transaction(async (c) => {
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

      return visible(await work(c));
    });
  }

  api.post<{ Body: Parameters }>(root, { config, schema: { body } }, async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(key)) {
      throw invalid('Укажите Idempotency-Key.');
    }

    const p = {
      key,
      termId: checkId(req.body.termId),
      groupIds: req.body.groupIds.map((v) => checkId(v)).sort(),
      sourceDraftIds: (req.body.sourceDraftIds ?? []).map((v) => checkId(v)).sort(),
      timeLimitMs: req.body.timeLimitMs ?? 30000,
    };
    const author = req.auth!.user.id;
    const job = await write(req, async (c) => {
      const prior = (
        await c.query<Job & { same: boolean }>(
          `
            SELECT
              ${columns},
              parameters = $3::jsonb AS same
            FROM
              timetable.generation_job
            WHERE
              author_id = $1
              AND parameters ->> 'key' = $2
          `,
          [author, key, p],
        )
      ).rows[0];
      if (prior) {
        if (!prior.same) {
          throw new AppError(409, 'KEY_REUSED', 'Этот ключ уже использован для других параметров.');
        }

        return prior;
      }

      await sources(c, p);
      const loads = await c.query(
        `
          SELECT DISTINCT
            group_id
          FROM
            timetable.study_load
          WHERE
            term_id = $1
            AND group_id = ANY ($2::bigint[])
        `,
        [p.termId, p.groupIds],
      );
      if (loads.rowCount !== p.groupIds.length) {
        throw invalid('Нет нагрузки для выбранной группы.');
      }

      return (
        await c.query<Job>(
          `
            INSERT INTO
              timetable.generation_job (author_id, parameters, input_revision)
            VALUES
              ($1, $2, $3)
            RETURNING
              ${columns}
          `,
          [author, p, await revision(c)],
        )
      ).rows[0]!;
    });

    return reply.code(202).send(job);
  });

  api.get<Route>(root + '/:id', { config }, (req) =>
    db.transaction(async (c) => visible(await find(c, req))),
  );

  api.post<Route>(root + '/:id/cancel', { config }, (req) =>
    write(req, async (c) => {
      const j = await find(c, req, true);
      if (!['QUEUED', 'RUNNING'].includes(j.status)) {
        return j;
      }

      return (
        await c.query<Job>(
          `
            UPDATE timetable.generation_job
            SET
              cancel_requested = true
            WHERE
              job_id = $1
            RETURNING
              ${columns}
          `,
          [j.id],
        )
      ).rows[0]!;
    }),
  );

  api.post<Route & { Body: { action: 'save' | 'discard' } }>(
    root + '/:id/resolve',
    {
      config,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['action'],
          properties: { action: { enum: ['save', 'discard'] } },
        },
      },
    },
    (req) =>
      write(req, async (c) => {
        const j = await find(c, req, true);
        const action = req.body.action;
        if (j.result?.resolution === action) {
          return j;
        }
        if (j.status !== 'CANCELLED' || !Array.isArray(j.result?.pending)) {
          throw new AppError(409, 'NOT_PENDING', 'Нет результата для подтверждения.');
        }
        if (action === 'save' && (await revision(c)) !== j.revision) {
          throw new AppError(409, 'STALE_INPUT', 'Данные изменились. Запустите расчёт повторно.');
        }

        const drafts =
          action === 'save' ? await saveDrafts(c, j, j.result.pending as Assignment[]) : [];
        await c.query('SELECT timetable.resolve_generation ($1, $2, $3, $4)', [
          j.id,
          j.author,
          action,
          JSON.stringify(drafts),
        ]);

        return find(c, req);
      }),
  );
}
