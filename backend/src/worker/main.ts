import { setTimeout as wait } from 'node:timers/promises';
import { Database } from '../infrastructure/database.ts';
import { workerConfig } from '../infrastructure/config.ts';
import { runOne } from './generation.ts';

const db = new Database(workerConfig());
let stopping = false;

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopping = true;
  });
}

try {
  while (!stopping) {
    try {
      if (!(await runOne(db))) {
        await wait(300);
      }
    } catch {
      console.error('Ошибка обработки задания. Повторное обращение к очереди через секунду.');
      await wait(1000);
    }
  }
} finally {
  await db.close();
}
