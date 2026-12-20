import type { Pool, PoolClient } from 'pg';
import type { Database } from './database.ts';
import type { Resource } from '../domain/catalog.ts';
import { AppError } from '../domain/errors.ts';
import { createHash } from 'node:crypto';

type Data = Record<string, unknown>;
type Reader = Pool | PoolClient;

const column = (key: string) => key.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
const missing = () => new AppError(404, 'NOT_FOUND', 'Запись не найдена.');
const stale = () => new AppError(412, 'STALE_VERSION', 'Запись изменилась. Обновите данные.');

// Явно перечисляем публичные поля, чтобы хеши паролей не попадали в поиск и ответ.
function projection(r: Resource) {
  const fields = Object.keys(r.fields).map((key) => {
    const field = 'x.' + column(key);
    const expr = key.endsWith('On')
      ? field + '::text'
      : key.endsWith('Time')
        ? 'to_char(' + field + ",'HH24:MI')"
        : field;

    return expr + ' AS "' + key + '"';
  });
  if (r.path === 'accounts') {
    fields.push('x.must_change_password AS "mustChangePassword"');
  }
  if ((r.key === 'person_id' && r.path !== 'people') || r.path === 'accounts') {
    fields.push(
      '(SELECT full_name FROM timetable.person p WHERE p.person_id = x.person_id) AS "fullName"',
    );
  }
  if (r.path === 'teachers') {
    fields.push(`
      ARRAY(
        SELECT discipline_id::text
        FROM timetable.teacher_discipline td
        WHERE td.teacher_id = x.person_id
        ORDER BY td.discipline_id
      ) AS "disciplineIds"
    `);
  }
  if (r.path === 'groups') {
    fields.push(
      '(SELECT students FROM timetable.group_size g WHERE g.group_id = x.group_id) AS students',
    );
  }

  return fields.join(', ');
}

export class Catalog {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  async list(
    r: Resource,
    q: string,
    limit: number,
    cursor: string,
    facultyId?: string,
    course?: string,
  ) {
    const search =
      r.path === 'groups'
        ? 'strpos(lower(item.name), lower($2))>0'
        : 'EXISTS (SELECT FROM jsonb_each_text(to_jsonb(item)) f WHERE strpos(lower(f.value),lower($2))>0)';
    const { rows } = await this.db.query(
      `
        SELECT
          *
        FROM
          (
            SELECT
              x.${r.key}::text AS id,
              ${projection(r)}
            FROM
              timetable.${r.table} x
            WHERE
              x.${r.key} > $1::bigint
              ${
                r.path === 'groups'
                  ? `
                AND ($4::bigint IS NULL OR x.faculty_id = $4)
                AND ($5::smallint IS NULL OR x.course = $5)
              `
                  : ''
              }
          ) item
        WHERE
          $2 = ''
          OR ${search}
        ORDER BY
          id::bigint
        LIMIT
          $3
      `,
      [cursor, q, limit + 1, ...(r.path === 'groups' ? [facultyId, course] : [])],
    );

    return {
      items: rows.slice(0, limit),
      nextCursor: rows.length > limit ? rows[limit - 1]!.id : null,
    };
  }

  async get(r: Resource, id: string, client: Reader = this.db.pool) {
    const { rows } = await client.query(
      `
        SELECT
          x.xmin::text AS version,
          x.${r.key}::text AS id,
          ${projection(r)}
        FROM
          timetable.${r.table} x
        WHERE
          x.${r.key} = $1
      `,
      [id],
    );
    if (!rows[0]) {
      throw missing();
    }

    const { version, ...item } = rows[0];
    const revision = createHash('sha256')
      .update(JSON.stringify([r.path, version, item]))
      .digest('hex');

    return { item, tag: '"' + revision + '"' };
  }

  async write(
    r: Resource,
    actor: Buffer,
    action: 'create' | 'update' | 'delete' | 'grant' | 'revoke',
    data: Data,
    id?: string,
    expected?: string,
    disciplineId?: string,
  ) {
    return this.db.transaction(async (client) => {
      // Берём блокировки в порядке триггера и после ожидания повторно проверяем администратора.
      await client.query('SELECT pg_advisory_xact_lock(134, 16)');
      const session = await client.query(
        `
          SELECT
            1
          FROM
            timetable.user_session u
            JOIN timetable.user_account a USING (account_id)
          WHERE
            u.token_hash = $1
            AND u.revoked_at IS NULL
            AND u.expires_at > clock_timestamp()
            AND a.is_active
            AND NOT a.must_change_password
            AND a.role = 'ADMIN'
        `,
        [actor],
      );
      if (!session.rowCount) {
        throw new AppError(401, 'UNAUTHENTICATED', 'Требуется повторный вход.');
      }

      const table = 'timetable.' + r.table;
      const keys = Object.keys(data);
      const allowed = new Set(Object.keys(r.fields));
      if (r.path === 'accounts') {
        allowed.add('passwordHash');
        allowed.add('mustChangePassword');
      }
      if (keys.some((key) => !allowed.has(key))) {
        throw new AppError(400, 'INVALID_FIELD', 'Неизвестное поле.');
      }

      const values = Object.values(data);
      if (action === 'create') {
        const result = await client.query(
          `
            INSERT INTO
              ${table} (${keys.map(column).join(',')})
            VALUES
              (${keys.map((_, i) => '$' + (i + 1)).join(',')})
            RETURNING
              ${r.key}::text AS id
          `,
          values,
        );
        return this.get(r, result.rows[0].id, client);
      }
      if (!id) {
        throw missing();
      }
      if (!expected) {
        throw new AppError(428, 'VERSION_REQUIRED', 'Передайте If-Match из карточки записи.');
      }

      await client.query(`SELECT 1 FROM ${table} WHERE ${r.key} = $1 FOR UPDATE`, [id]);
      if ((await this.get(r, id, client)).tag !== expected) {
        throw stale();
      }
      if (action === 'delete') {
        if (r.path === 'people') {
          const linked = await client.query(
            `
              SELECT
              FROM
                timetable.student
              WHERE
                person_id = $1
              UNION ALL
              SELECT
              FROM
                timetable.teacher
              WHERE
                person_id = $1
              UNION ALL
              SELECT
              FROM
                timetable.administrator
              WHERE
                person_id = $1
              UNION ALL
              SELECT
              FROM
                timetable.user_account
              WHERE
                person_id = $1
            `,
            [id],
          );
          if (linked.rowCount) {
            throw new AppError(
              409,
              'RELATED_RECORDS',
              'С персоной связаны профили или учётные записи.',
            );
          }
        }

        await client.query(`DELETE FROM ${table} WHERE ${r.key} = $1`, [id]);

        return null;
      }
      if (action === 'grant' || action === 'revoke') {
        if (action === 'grant') {
          await client.query(
            `
              INSERT INTO
                timetable.teacher_discipline (teacher_id, discipline_id)
              VALUES
                ($1, $2)
              ON CONFLICT DO NOTHING
            `,
            [id, disciplineId],
          );
        } else {
          const result = await client.query(
            `
              DELETE FROM timetable.teacher_discipline
              WHERE
                teacher_id = $1
                AND discipline_id = $2
            `,
            [id, disciplineId],
          );
          if (!result.rowCount) {
            throw missing();
          }
        }
      } else {
        const assignments = keys.map((k, i) => column(k) + '=$' + (i + 1));
        await client.query(
          `UPDATE ${table} SET ${assignments.join(',')} WHERE ${r.key}=$${keys.length + 1}`,
          [...values, id],
        );
      }

      return this.get(r, id, client);
    });
  }
}
