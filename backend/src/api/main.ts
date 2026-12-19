import { createApi } from './app.ts';
import { loadConfig } from '../infrastructure/config.ts';
import { Database } from '../infrastructure/database.ts';

async function main() {
  const config = loadConfig();
  const database = new Database(config.database, () =>
    console.error('Ошибка фонового соединения PostgreSQL.'),
  );
  const api = createApi({ database, config, logger: true });
  let closing = false;

  async function close() {
    if (closing) {
      return;
    }

    closing = true;
    try {
      await api.close();
    } catch {
      process.exitCode = 1;
    }
  }

  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  try {
    await database.query('SELECT 1');
    const url = await api.listen({ host: config.host, port: config.port });
    console.log('Schedule API', url);
  } catch {
    await close();
    throw Error(
      'Не удалось запустить API. Проверьте подключение к schedule_app и настройки порта.',
    );
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Ошибка конфигурации API.');
  process.exitCode = 1;
}
