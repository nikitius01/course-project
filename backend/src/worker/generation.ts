import { randomUUID } from 'node:crypto';
import { generate } from '../domain/generation.ts';
import { AppError } from '../domain/errors.ts';
import type { Database } from '../infrastructure/database.ts';
import { columns, revision, saveDrafts, snapshot, type Job } from '../infrastructure/generation.ts';

export async function runOne(db: Database, now?: Date) {
  const token = randomUUID();
  await db.query('SELECT timetable.reap_cancelled ()');
  const job = (await db.query<Job>(`SELECT ${columns} FROM timetable.claim_job ($1)`, [token]))
    .rows[0];
  if (!job) {
    return false;
  }

  const lease = [job.id, token];

  async function finish(result?: Awaited<ReturnType<typeof generate>>, failure?: object) {
    await db.transaction(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(134, 16)');
      const cancel = (await c.query('SELECT timetable.heartbeat_job ($1, $2, 99) stop', lease))
        .rows[0]!.stop;
      const base = await revision(c);
      let status = result?.status ?? 'FAILED';
      let payload: object = { ...result?.summary, ...failure, draftIds: [] };
      if (cancel || status === 'CANCELLED') {
        status = 'CANCELLED';
        payload = {
          ...payload,
          ...(result ? { pending: result.assignments } : { resolution: 'discard' }),
        };
      } else if (base !== job!.revision && !result) {
        status = 'FAILED';
        payload = { ...payload, code: 'STALE_INPUT' };
      } else if (result) {
        payload = { ...payload, draftIds: await saveDrafts(c, job!, result.assignments) };
      }

      await c.query('SELECT timetable.complete_generation ($1, $2, $3, $4, $5)', [
        ...lease,
        status,
        payload,
        base,
      ]);
    });
  }

  try {
    const input = await db.transaction(async (c) => {
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      if ((await revision(c)) !== job.revision) {
        return null;
      }

      return snapshot(c, job.parameters, now);
    });
    if (!input) {
      await finish(undefined, { code: 'STALE_INPUT' });
    } else {
      const result = await generate(
        input,
        job.parameters.timeLimitMs,
        async (assigned, planned) => {
          const progress = Math.min(98, Math.floor((100 * assigned) / planned));
          return (
            await db.query('SELECT timetable.generation_progress ($1, $2, $3, $4) stop', [
              ...lease,
              progress,
              { assigned, planned },
            ])
          ).rows[0]!.stop;
        },
      );
      await finish(result);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('LEASE_LOST')) {
      return true;
    }

    await finish(
      undefined,
      error instanceof AppError
        ? {
            code: error.code,
            message: error.message,
            issues: 'issues' in error ? error.issues : [],
          }
        : { code: 'GENERATION_FAILED' },
    );
    if (!(error instanceof AppError)) {
      throw error;
    }
  }

  return true;
}
