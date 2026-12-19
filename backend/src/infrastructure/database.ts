import pg from 'pg';
import type { PoolClient, QueryResultRow } from 'pg';
import type { Config } from './config.ts';

export class Database {
  readonly pool: pg.Pool;

  constructor(config: Config['database'], onIdleError: () => void = () => {}) {
    this.pool = new pg.Pool({
      ...config,
      connectionTimeoutMillis: 3000,
      idleTimeoutMillis: 10_000,
      options: [
        '-c search_path=pg_catalog,timetable,pg_temp',
        '-c timezone=UTC',
        '-c statement_timeout=5000',
        '-c idle_in_transaction_session_timeout=10000',
      ].join(' '),
    });
    this.pool.on('error', onIdleError);
  }

  async query<T extends QueryResultRow>(sql: string, values: unknown[] = []) {
    return this.pool.query<T>(sql, values);
  }

  async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let destroy = false;
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      const result = await work(client);
      await client.query('COMMIT');

      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroy = true;
      }

      throw error;
    } finally {
      client.release(destroy);
    }
  }

  async close() {
    await this.pool.end();
  }
}
