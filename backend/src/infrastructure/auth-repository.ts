import type { PoolClient } from 'pg';
import type { UserProfile } from '../../../shared/auth.ts';
import type { AuthRepository, Credentials } from '../application/auth.ts';
import { Database } from './database.ts';

const profile = `a.account_id::text AS id, a.person_id::text AS "personId", a.login,
 p.full_name AS "fullName", a.role, a.must_change_password AS "mustChangePassword",
 s.group_id::text AS "groupId", t.person_id::text AS "teacherId"`;

const people = `timetable.user_account a JOIN timetable.person p USING(person_id)
 LEFT JOIN timetable.student s USING(person_id) LEFT JOIN timetable.teacher t USING(person_id)`;

type CredentialRow = UserProfile & { passwordHash: string; active: boolean };

function credential(row: CredentialRow | undefined): Credentials | null {
  if (!row) {
    return null;
  }

  const { passwordHash, active, ...user } = row;

  return { user, passwordHash, active };
}

export class PgAuthRepository implements AuthRepository {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  async credentials(login: string) {
    const result = await this.db.query<CredentialRow>(
      `
        SELECT
          ${profile},
          a.password_hash AS "passwordHash",
          a.is_active AS active
        FROM
          ${people}
        WHERE
          a.login = $1
      `,
      [login],
    );
    return credential(result.rows[0]);
  }

  async credentialsById(id: string) {
    const result = await this.db.query<CredentialRow>(
      `
        SELECT
          ${profile},
          a.password_hash AS "passwordHash",
          a.is_active AS active
        FROM
          ${people}
        WHERE
          a.account_id = $1
      `,
      [id],
    );
    return credential(result.rows[0]);
  }

  async issueSession(snapshot: Credentials, tokenHash: Buffer, expiresAt: Date) {
    return this.db.transaction(async (client) => {
      // Соблюдаем порядок триггеров учётных записей. Сначала берём общую блокировку, затем блокируем строки.
      await client.query('SELECT pg_advisory_xact_lock(134, 16)');
      const result = await client.query<CredentialRow>(
        `
          SELECT
            ${profile},
            a.password_hash AS "passwordHash",
            a.is_active AS active
          FROM
            ${people}
          WHERE
            a.account_id = $1
        `,
        [snapshot.user.id],
      );
      const current = credential(result.rows[0]);
      if (
        !current?.active ||
        current.passwordHash !== snapshot.passwordHash ||
        current.user.personId !== snapshot.user.personId ||
        current.user.role !== snapshot.user.role ||
        current.user.mustChangePassword !== snapshot.user.mustChangePassword
      ) {
        return null;
      }

      await client.query(
        `
          INSERT INTO
            timetable.user_session (token_hash, account_id, expires_at)
          VALUES
            ($1, $2, $3)
        `,
        [tokenHash, current.user.id, expiresAt],
      );

      return current.user;
    });
  }

  async session(tokenHash: Buffer) {
    const result = await this.db.query<UserProfile>(
      `
        SELECT
          ${profile}
        FROM
          ${people}
          JOIN timetable.user_session u ON a.account_id = u.account_id
        WHERE
          u.token_hash = $1
          AND u.revoked_at IS NULL
          AND u.expires_at > clock_timestamp()
          AND a.is_active
      `,
      [tokenHash],
    );
    return result.rows[0] ?? null;
  }

  async revoke(tokenHash: Buffer) {
    await this.db.query(
      `
        UPDATE timetable.user_session
        SET
          revoked_at = clock_timestamp()
        WHERE
          token_hash = $1
          AND revoked_at IS NULL
      `,
      [tokenHash],
    );
  }

  async replacePassword(id: string, expectedHash: string, tokenHash: Buffer, newHash: string) {
    return this.db.transaction(async (client: PoolClient) => {
      await client.query('SELECT pg_advisory_xact_lock(134, 16)');
      const result = await client.query(
        `
          UPDATE timetable.user_account a
          SET
            password_hash = $1,
            must_change_password = false
          WHERE
            a.account_id = $2
            AND a.is_active
            AND a.password_hash = $3
            AND EXISTS (
              SELECT
              FROM
                timetable.user_session u
              WHERE
                u.account_id = a.account_id
                AND u.token_hash = $4
                AND u.revoked_at IS NULL
                AND u.expires_at > clock_timestamp()
            )
        `,
        [newHash, id, expectedHash, tokenHash],
      );

      return result.rowCount === 1;
    });
  }
}
