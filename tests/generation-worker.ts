import { Database } from '../backend/src/infrastructure/database.ts';
import { runOne } from '../backend/src/worker/generation.ts';

const port = Number(process.env.TEST_DB_PORT);

if (!port || port === 55433) {
  throw Error('Требуется временная база.');
}

const db = new Database({
  host: '127.0.0.1',
  port,
  database: 'generation_b',
  user: 'timetable_worker',
  password: process.env.TEST_DB_WORKER_PASSWORD!,
  max: 2,
});

try {
  if (!(await runOne(db, new Date('2026-08-30T09:00:00Z')))) {
    throw Error('Нет заданий');
  }
} finally {
  await db.close();
}
