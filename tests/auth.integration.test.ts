import { before, after, beforeEach, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { createApi } from '../backend/src/api/app.ts';
import { loadConfig } from '../backend/src/infrastructure/config.ts';
import { Database } from '../backend/src/infrastructure/database.ts';
import { PgAuthRepository } from '../backend/src/infrastructure/auth-repository.ts';
import { hashPassword, verifyPassword } from '../backend/src/infrastructure/passwords.ts';
import { teacherScope } from '../backend/src/domain/access.ts';
import type { SessionResponse } from '../shared/auth.ts';

if (!process.env.TEST_DB_PORT) {
  throw Error('Запускайте через npm run test:integration');
}

const origin = 'http://127.0.0.1:3000';

const config = loadConfig({
  NODE_ENV: 'test',
  APP_ORIGIN: origin,
  PGPORT: process.env.TEST_DB_PORT,
  PGPASSWORD: process.env.TEST_DB_API_PASSWORD,
  LOGIN_RATE_LIMIT: '200',
});

const owner = new pg.Pool({
  host: '127.0.0.1',
  port: config.database.port,
  database: 'schedule_app',
  user: 'postgres',
  password: process.env.TEST_DB_OWNER_PASSWORD,
});

type Original = { account_id: string; password_hash: string; role: string };

let originals: Original[];
let api: ReturnType<typeof createApi>;
const passwordFor = (role: string) => process.env['TEST_' + role + '_PASSWORD']!;

const loginFor: Record<string, string> = {
  ADMIN: 'admin',
  DISPATCHER: 'dispatcher',
  TEACHER: 'teacher1',
  STUDENT: 'student1',
};

const calendar = {
  term: { startsOn: '2026-08-31', endsOn: '2026-12-26' },
  pattern: { kind: 'weekly', dayOfWeek: 1, weekType: 'ODD' },
};

type Session = SessionResponse & { cookie: string };

async function login(
  role = 'TEACHER',
  password = passwordFor(role),
  server = api,
): Promise<Session> {
  const response = await server.inject({
    method: 'POST',
    url: '/api/v1/session',
    headers: { origin },
    payload: { login: loginFor[role], password },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert(!response.body.includes(password));
  assert(!response.body.includes('passwordHash'));
  const cookie = String(response.headers['set-cookie']);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Path=\//);

  return { ...response.json<SessionResponse>(), cookie: cookie.split(';')[0]! };
}

const headers = (s: Session) => ({ origin, cookie: s.cookie, 'x-csrf-token': s.csrfToken });

async function enableFullAccounts() {
  await owner.query('UPDATE timetable.user_account SET must_change_password = false');
}

before(async () => {
  originals = (
    await owner.query<Original>(
      'SELECT account_id, password_hash, role FROM timetable.user_account',
    )
  ).rows;
});

after(async () => {
  await owner.end();
});

beforeEach(async () => {
  await owner.query('DELETE FROM timetable.user_session');
  for (const row of originals) {
    await owner.query(
      `
        UPDATE timetable.user_account
        SET
          password_hash = $1,
          role = $2,
          is_active = true,
          must_change_password = true
        WHERE
          account_id = $3
      `,
      [row.password_hash, row.role, row.account_id],
    );
  }

  api = createApi({ database: new Database(config.database), config });
});

afterEach(async () => {
  await api.close();
});

test('вход четырёх ролей, профиль и хранение только хеша идентификатора сеанса', async () => {
  assert.equal((await api.inject('/health/ready')).statusCode, 200);
  for (const role of ['ADMIN', 'DISPATCHER', 'TEACHER', 'STUDENT']) {
    const s = await login(role);
    assert.equal(s.user.role, role);
    assert.equal(s.user.mustChangePassword, true);
    assert.equal(typeof s.user.id, 'string');
    assert.equal(typeof s.user.personId, 'string');
    const me = await api.inject({ url: '/api/v1/session', headers: { cookie: s.cookie } });
    assert.deepEqual(me.json(), { user: s.user, csrfToken: s.csrfToken });
    const raw = s.cookie.split('=')[1]!;
    const stored = await owner.query(
      `
        SELECT
          encode(token_hash, 'hex') AS hash
        FROM
          timetable.user_session
        WHERE
          account_id = $1
      `,
      [s.user.id],
    );
    assert.equal(stored.rows[0].hash, createHash('sha256').update(raw).digest('hex'));
    assert.notEqual(stored.rows[0].hash, raw);
  }
});

test('неверный пароль, неизвестный и отключённый логины дают одинаковую ошибку', async () => {
  await owner.query("UPDATE timetable.user_account SET is_active = false WHERE role = 'TEACHER'");
  const results: string[] = [];
  for (const [login, password] of [
    ['teacher1', passwordFor('TEACHER')],
    ['missing', 'wrong-password'],
    ['student1', 'wrong-password'],
    ["' OR 1=1 --", 'wrong-password'],
  ]) {
    const r = await api.inject({
      method: 'POST',
      url: '/api/v1/session',
      headers: { origin },
      payload: { login, password },
    });
    assert.equal(r.statusCode, 401);
    assert.equal(r.headers['set-cookie'], undefined);
    results.push(r.body);
  }

  assert(results.every((value) => value === results[0]));
  assert.equal(
    (await owner.query('SELECT count(*)::int AS n FROM timetable.user_session')).rows[0].n,
    0,
  );
});

test('временный пароль закрывает прикладные действия; смена отзывает все сеансы и требует новый вход', async () => {
  const s = await login();
  const other = await login();
  const blocked = await api.inject({
    method: 'POST',
    url: '/api/v1/calendar/preview',
    headers: headers(s),
    payload: calendar,
  });
  assert.equal(blocked.statusCode, 403);
  assert.equal(blocked.json().code, 'PASSWORD_CHANGE_REQUIRED');
  const change = (currentPassword: string, newPassword: string) =>
    api.inject({
      method: 'PUT',
      url: '/api/v1/me/password',
      headers: headers(s),
      payload: { currentPassword, newPassword },
    });
  assert.equal((await change('wrong-password', 'New-secure-password-2026')).statusCode, 401);
  assert.equal((await change(passwordFor('TEACHER'), 'short')).statusCode, 422);
  assert.equal((await change(passwordFor('TEACHER'), passwordFor('TEACHER'))).statusCode, 422);
  const result = await change(passwordFor('TEACHER'), 'New-secure-password-2026');
  assert.equal(result.statusCode, 200);
  assert.equal(result.json().reauthenticationRequired, true);
  assert.match(String(result.headers['set-cookie']), /Max-Age=0/);
  for (const session of [s, other]) {
    assert.equal(
      (await api.inject({ url: '/api/v1/session', headers: headers(session) })).statusCode,
      401,
    );
  }

  const retry = await api.inject({
    method: 'POST',
    url: '/api/v1/session',
    headers: { origin },
    payload: { login: 'teacher1', password: passwordFor('TEACHER') },
  });
  assert.equal(retry.statusCode, 401);
  const fresh = await login('TEACHER', 'New-secure-password-2026');
  assert.equal(fresh.user.mustChangePassword, false);
  const row = (
    await owner.query('SELECT password_hash FROM timetable.user_account WHERE account_id = $1', [
      s.user.id,
    ])
  ).rows[0];
  assert.match(row.password_hash, /^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
  assert.equal(await verifyPassword('New-secure-password-2026', row.password_hash), true);
});

test('выход, срок сеанса, блокировка, смена роли и сброс пароля отзывают доступ', async () => {
  let s = await login();
  const logout = await api.inject({
    method: 'DELETE',
    url: '/api/v1/session',
    headers: headers(s),
  });
  assert.equal(logout.statusCode, 204);
  assert.equal((await api.inject({ url: '/api/v1/session', headers: headers(s) })).statusCode, 401);
  s = await login();
  await owner.query(
    `
      UPDATE timetable.user_session
      SET
        created_at = now() - interval '2 days',
        expires_at = now() - interval '1 day'
    `,
  );
  assert.equal((await api.inject({ url: '/api/v1/session', headers: headers(s) })).statusCode, 401);
  s = await login();
  await owner.query("UPDATE timetable.user_account SET is_active = false WHERE role = 'TEACHER'");
  assert.equal((await api.inject({ url: '/api/v1/session', headers: headers(s) })).statusCode, 401);
  await owner.query("UPDATE timetable.user_account SET is_active = true WHERE login = 'teacher1'");
  s = await login();
  await owner.query(`
    UPDATE timetable.user_account
    SET role = 'DISPATCHER'
    WHERE
      login = 'teacher1'
  `);
  assert.equal((await api.inject({ url: '/api/v1/session', headers: headers(s) })).statusCode, 401);
  s = await login();
  await owner.query(
    `
      UPDATE timetable.user_account
      SET
        password_hash = $1,
        must_change_password = true
      WHERE
        login = 'teacher1'
    `,
    [await hashPassword('Reset-temporary-password')],
  );
  assert.equal((await api.inject({ url: '/api/v1/session', headers: headers(s) })).statusCode, 401);
});

test('Origin, CSRF, некорректные cookie и структура JSON проверяются на границе API', async () => {
  const s = await login();
  for (const originValue of [undefined, 'https://other.example']) {
    const r = await api.inject({
      method: 'POST',
      url: '/api/v1/session',
      headers: originValue ? { origin: originValue } : {},
      payload: { login: 'teacher1', password: passwordFor('TEACHER') },
    });
    assert.equal(r.statusCode, 403);
  }

  for (const h of [
    { origin, cookie: s.cookie },
    { ...headers(s), 'x-csrf-token': '0'.repeat(64) },
    { ...headers(s), origin: 'http://other.example' },
  ]) {
    assert.equal(
      (await api.inject({ method: 'DELETE', url: '/api/v1/session', headers: h })).statusCode,
      403,
    );
  }

  assert.equal((await api.inject({ url: '/api/v1/session', headers: headers(s) })).statusCode, 200);
  for (const cookie of [
    'schedule_session=invalid',
    s.cookie + '; ' + s.cookie,
    'schedule_session=' + '0'.repeat(64),
  ]) {
    assert.equal(
      (await api.inject({ url: '/api/v1/session', headers: { cookie } })).statusCode,
      401,
    );
  }

  for (const payload of [
    { login: 'teacher1', password: 'abc', role: 'ADMIN' },
    { login: 1, password: 'abc' },
  ]) {
    assert.equal(
      (await api.inject({ method: 'POST', url: '/api/v1/session', headers: { origin }, payload }))
        .statusCode,
      400,
    );
  }
});

test('права четырёх ролей: предварительный расчёт доступен только диспетчеру; календарный контракт сохранён', async () => {
  await enableFullAccounts();
  for (const role of ['ADMIN', 'DISPATCHER', 'TEACHER', 'STUDENT']) {
    const s = await login(role);
    const r = await api.inject({
      method: 'POST',
      url: '/api/v1/calendar/preview',
      headers: headers(s),
      payload: calendar,
    });
    assert.equal(r.statusCode, role === 'DISPATCHER' ? 200 : 403);
    if (role === 'DISPATCHER') {
      assert.equal(r.json().count, 9);
    }
  }

  const s = await login('DISPATCHER');
  const post = (pattern: object) =>
    api.inject({
      method: 'POST',
      url: '/api/v1/calendar/preview',
      headers: headers(s),
      payload: { term: calendar.term, pattern },
    });
  assert.deepEqual((await post({ kind: 'once', date: '2026-09-01' })).json(), {
    count: 1,
    dates: ['2026-09-01'],
  });
  assert.deepEqual((await post({ kind: 'once', date: '2026-09-06' })).json(), {
    code: 'OUTSIDE_CALENDAR',
    field: 'pattern.date',
  });
  assert.equal((await post({ kind: 'weekly', dayOfWeek: '1', weekType: 'EVEN' })).statusCode, 400);
  assert.equal((await post({ kind: 'once', date: '2026-09-01', dayOfWeek: 1 })).statusCode, 400);
});

test('проверка объекта использует личность из сеанса; диспетчер не получает личную причину', async () => {
  await enableFullAccounts();

  api.get<{ Params: { id: string } }>(
    '/api/v1/test/blocks/:id',
    { config: { permission: 'blocks.read' } },
    async (request) => {
      const scope = teacherScope(request.auth!.user, request.params.id, 'read');
      const result = await owner.query(
        `
          SELECT
            teacher_id::text AS "teacherId",
            block_date AS date,
            reason
          FROM
            timetable.teacher_block
          WHERE
            teacher_id = $1
        `,
        [scope.teacherId],
      );

      return result.rows.map((row) => ({
        teacherId: row.teacherId,
        date: row.date,
        ...(scope.includeReason ? { reason: row.reason } : {}),
      }));
    },
  );
  const teacher = await login();
  const dispatcher = await login('DISPATCHER');
  const student = await login('STUDENT');
  assert.equal(
    (await api.inject({ url: '/api/v1/test/blocks/2', headers: headers(teacher) })).statusCode,
    404,
  );
  const own = await api.inject({ url: '/api/v1/test/blocks/1', headers: headers(teacher) });
  assert.equal(own.statusCode, 200);
  assert.equal(own.json()[0].reason, 'Заседание кафедры');
  const view = await api.inject({ url: '/api/v1/test/blocks/1', headers: headers(dispatcher) });
  assert.equal(view.statusCode, 200);
  assert.equal(Object.hasOwn(view.json()[0], 'reason'), false);
  assert.equal(
    (await api.inject({ url: '/api/v1/test/blocks/1', headers: headers(student) })).statusCode,
    403,
  );
  assert.throws(() => teacherScope(teacher.user, '2', 'write'), { status: 404 });
  assert.throws(() => teacherScope(dispatcher.user, '1', 'write'), { status: 403 });
});

test('сеанс сохраняется после перезапуска API, cookie production имеет Secure и __Host-', async () => {
  const s = await login();
  await api.close();
  api = createApi({ database: new Database(config.database), config });
  assert.equal((await api.inject({ url: '/api/v1/session', headers: headers(s) })).statusCode, 200);
  const production = createApi({
    database: new Database(config.database),
    config: { ...config, secureCookie: true },
  });
  try {
    const response = await production.inject({
      method: 'POST',
      url: '/api/v1/session',
      headers: { origin },
      payload: { login: 'teacher1', password: passwordFor('TEACHER') },
    });
    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers['set-cookie']), /^__Host-schedule_session=/);
    assert.match(String(response.headers['set-cookie']), /; Secure/);
  } finally {
    await production.close();
  }
});

test('лимит попыток возвращает 429 и Retry-After', async () => {
  await api.close();
  api = createApi({
    database: new Database(config.database),
    config: { ...config, loginLimit: 2 },
  });
  for (let i = 0; i < 2; i++) {
    await api.inject({
      method: 'POST',
      url: '/api/v1/session',
      headers: { origin },
      payload: { login: 'absent', password: 'invalid' },
    });
  }

  const response = await api.inject({
    method: 'POST',
    url: '/api/v1/session',
    headers: { origin },
    payload: { login: 'absent', password: 'invalid' },
  });
  assert.equal(response.statusCode, 429);
  assert(Number(response.headers['retry-after']) > 0);
});

test('пароль не меняется после отзыва сеанса; конкурентная смена фиксируется один раз', async () => {
  const s = await login();
  const other = await login();
  const payload = {
    currentPassword: passwordFor('TEACHER'),
    newPassword: 'Concurrent-new-password',
  };
  const results = await Promise.all(
    [s, other].map((session) =>
      api.inject({ method: 'PUT', url: '/api/v1/me/password', headers: headers(session), payload }),
    ),
  );
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 401]);
  assert.equal(
    (await api.inject({ method: 'PUT', url: '/api/v1/me/password', headers: headers(s), payload }))
      .statusCode,
    401,
  );
});

test('изменение аккаунта между проверкой пароля и созданием сеанса не воскрешает доступ', async () => {
  const db = new Database(config.database);
  const repository = new PgAuthRepository(db);
  try {
    const snapshot = await repository.credentials('teacher1');
    assert(snapshot);
    await owner.query(`
      UPDATE timetable.user_account
      SET role = 'DISPATCHER'
      WHERE
        login = 'teacher1'
    `);
    assert.equal(
      await repository.issueSession(snapshot, randomBytes(32), new Date(Date.now() + 60_000)),
      null,
    );
    assert.equal(
      (await owner.query('SELECT count(*)::int AS n FROM timetable.user_session')).rows[0].n,
      0,
    );
  } finally {
    await db.close();
  }
});

test('ошибки SQL и неожиданные исключения не раскрывают запросы, секреты и стек', async () => {
  api.get('/test/error', { config: { public: true } }, async () => {
    throw Error('SELECT password_hash SECRET_MARKER');
  });

  api.get('/test/sql', { config: { public: true } }, async () => {
    throw Object.assign(Error('SQL SECRET_MARKER'), { code: '23505' });
  });
  for (const [url, status] of [
    ['/test/error', 500],
    ['/test/sql', 409],
  ] as const) {
    const r = await api.inject(url);
    assert.equal(r.statusCode, status);
    assert(!r.body.includes('SECRET_MARKER'));
    assert(!r.body.includes('stack'));
    assert(!r.body.includes('SELECT'));
  }
});

test('ошибка в транзакции откатывает записи и возвращает соединение в пул', async () => {
  const db = new Database(config.database);
  try {
    const id = originals[0]!.account_id;
    const hash = randomBytes(32);
    await assert.rejects(
      db.transaction(async (client) => {
        await client.query(
          `
            INSERT INTO
              timetable.user_session (token_hash, account_id, expires_at)
            VALUES
              ($1, $2, now() + interval '1 hour')
          `,
          [hash, id],
        );
        await client.query(
          `
            INSERT INTO
              timetable.user_session (token_hash, account_id, expires_at)
            VALUES
              ($1, $2, now() + interval '1 hour')
          `,
          [hash, id],
        );
      }),
      { code: '23505' },
    );
    assert.equal(
      (await db.query('SELECT count(*)::int AS n FROM timetable.user_session')).rows[0]!.n,
      0,
    );
    assert.equal((await db.query('SELECT 1 AS n')).rows[0]!.n, 1);
  } finally {
    await db.close();
  }
});

test('журнал содержит метаданные запроса, но не пароли, cookie, CSRF, причины и текст исключения', async () => {
  await api.close();
  let captured = '';
  api = createApi({
    database: new Database(config.database),
    config,
    logger: {
      stream: {
        write: (line) => {
          captured += line;
        },
      },
    },
  });

  api.get('/test/log-error', { config: { public: true } }, async () => {
    throw Error('SQL SECRET_LOG_MARKER Заседание кафедры');
  });
  const s = await login();
  await api.inject({ url: '/api/v1/session', headers: headers(s) });
  await api.inject('/test/log-error?password=SECRET_LOG_MARKER');
  for (const secret of [
    passwordFor('TEACHER'),
    s.cookie.split('=')[1]!,
    s.csrfToken,
    'SECRET_LOG_MARKER',
    'Заседание кафедры',
  ]) {
    assert(!captured.includes(secret));
  }

  const records = captured
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert(records.some((row) => row.route === '/api/v1/session' && row.status === 200));
  assert(records.some((row) => row.code === 'INTERNAL_ERROR'));
});

test('матрица полномочий применяется HTTP-границей для всех четырёх ролей', async () => {
  await enableFullAccounts();
  const cases = [
    ['accounts.manage', ['ADMIN']],
    ['catalog.write', ['ADMIN']],
    ['planning.manage', ['DISPATCHER']],
    ['workload.read', ['TEACHER', 'DISPATCHER']],
    ['audit.read', ['DISPATCHER']],
    ['blocks.manage', ['TEACHER']],
  ] as const;
  for (const [permission] of cases) {
    api.get('/api/v1/test/access/' + permission, { config: { permission } }, async () => ({
      allowed: true,
    }));
  }

  for (const role of ['ADMIN', 'DISPATCHER', 'TEACHER', 'STUDENT']) {
    const s = await login(role);
    for (const [permission, allowed] of cases) {
      const expected: readonly string[] = allowed;
      const result = await api.inject({
        url: '/api/v1/test/access/' + permission,
        headers: headers(s),
      });
      assert.equal(
        result.statusCode,
        expected.includes(role) ? 200 : 403,
        role + ': ' + permission,
      );
    }
  }
});

type CatalogMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT';

function catalogClient(session: Session) {
  return async (
    method: CatalogMethod,
    path: string,
    status: number,
    payload?: object,
    tag?: string,
  ) => {
    const url = '/api/v1/' + (path.startsWith('accounts') ? '' : 'catalog/') + path;
    const r = await api.inject({
      method,
      url,
      headers: { ...headers(session), ...(tag ? { 'if-match': tag } : {}) },
      ...(payload ? { payload } : {}),
    });
    assert.equal(r.statusCode, status, method + ' ' + path + ' ' + r.body);

    return { data: r.body ? r.json() : null, tag: r.headers.etag as string };
  };
}

test('Этап 6. Создание, чтение, изменение и удаление справочников и допусков', async () => {
  await enableFullAccounts();
  const call = catalogClient(await login('ADMIN'));
  const cleanup: string[] = [];

  async function create(path: string, data: object, update: object) {
    const created = await call('POST', path, 201, data);
    const url = path + '/' + created.data.id;
    cleanup.unshift(url);
    const row = await call('GET', url, 200);
    assert.deepEqual(row.data, created.data);
    assert(row.tag);
    const saved = await call('PATCH', url, 200, update, row.tag);
    for (const [k, v] of Object.entries(update)) {
      assert.equal(saved.data[k], v);
    }

    assert.notEqual(saved.tag, row.tag);

    return saved.data.id as string;
  }

  const group = await create(
    'groups',
    { name: 'Факультет-6', course: 1, specialty: 'БД' },
    { course: 2 },
  );
  const sub = await create(
    'groups',
    { name: 'Факультет-6-А', course: 2, specialty: 'БД', parentGroupId: group },
    { name: 'Факультет-6-Б' },
  );
  const personId = await create(
    'people',
    { fullName: 'Иванов Иван', email: 'ivan@example.test' },
    { phone: '+375 00' },
  );
  await create('students', { personId, groupId: group, studentNumber: 'К-600' }, { groupId: sub });
  await create('administrators', { personId, adminLevel: 1 }, { adminLevel: 2 });
  await create(
    'teachers',
    { personId, department: 'ИТ', position: 'Ассистент' },
    { position: 'Доцент' },
  );
  const discipline = await create(
    'disciplines',
    { name: 'Практикум', shortName: 'П', hours: 10 },
    { hours: 20 },
  );
  const teacher = 'teachers/' + personId;
  const link = teacher + '/disciplines/' + discipline;
  const before = await call('GET', teacher, 200);
  const grant = await call('PUT', link, 200, undefined, before.tag);
  assert.deepEqual(grant.data.disciplineIds, [discipline]);
  await call('DELETE', link, 412, undefined, before.tag);
  await call('DELETE', link, 204, undefined, grant.tag);
  assert.deepEqual((await call('GET', teacher, 200)).data.disciplineIds, []);
  const buildingId = await create(
    'buildings',
    { name: 'Новый', address: 'Минск' },
    { address: 'Минск, 1' },
  );
  await create(
    'rooms',
    { buildingId, number: '101', capacity: 30, roomType: 'GENERAL' },
    { capacity: 35 },
  );
  await create(
    'time-slots',
    { slotId: 6, lessonNo: 6, startTime: '17:00', endTime: '18:30' },
    { endTime: '18:35' },
  );
  await create(
    'terms',
    { academicYear: '2026/2027', semester: 2, startsOn: '2027-02-01', endsOn: '2027-05-01' },
    { endsOn: '2027-05-02' },
  );
  for (const name of ['people/' + personId, 'groups/' + group, 'buildings/' + buildingId]) {
    await call('DELETE', name, 409, undefined, (await call('GET', name, 200)).tag);
  }

  for (const name of cleanup) {
    await call('DELETE', name, 204, undefined, (await call('GET', name, 200)).tag);
    await call('GET', name, 404);
  }
});

test('Этап 6. Поиск, права, иерархия, пересечения и версии', async () => {
  await enableFullAccounts();
  const call = catalogClient(await login('ADMIN'));
  const dispatcher = catalogClient(await login('DISPATCHER'));
  const student = catalogClient(await login('STUDENT'));
  await dispatcher('GET', 'teachers', 200);
  for (const path of ['accounts', 'students', 'people/1', 'administrators']) {
    await dispatcher('GET', path, 403);
  }

  await dispatcher('POST', 'groups', 403, {});
  await student('GET', 'teachers/1', 403);
  const page = (await call('GET', 'groups?q=Г&limit=1', 200)).data;
  assert.equal(page.items.length, 1);
  assert.equal(page.nextCursor, '1');
  assert.equal((await call('GET', 'groups?q=Г&cursor=1', 200)).data.items.length, 2);
  await call('GET', 'groups?limit=101', 400);
  await call('GET', 'groups/9223372036854775808', 400);
  await call('GET', 'groups/123456', 404);
  const tag = (await call('GET', 'groups/1', 200)).tag;
  await call('PATCH', 'groups/1', 428, { course: 3 });
  await call('PATCH', 'groups/1', 409, { parentGroupId: '2' }, tag);
  await call('PATCH', 'groups/1', 400, { course: 2.5 }, tag);
  await call('PATCH', 'groups/1', 400, { name: ' ' }, tag);
  await call('PATCH', 'groups/1', 400, { passwordHash: 'invalid' }, tag);
  await call('PATCH', 'groups/1', 400, {}, tag);
  await call('PATCH', 'groups/1', 412, { course: 3 }, '"old"');
  await call('POST', 'rooms', 409, {
    buildingId: '1',
    number: '101',
    capacity: 40,
    roomType: 'GENERAL',
  });
  await call('POST', 'rooms', 409, {
    buildingId: '9999',
    number: '101',
    capacity: 40,
    roomType: 'GENERAL',
  });
  await call('POST', 'time-slots', 409, {
    slotId: 7,
    lessonNo: 7,
    startTime: '08:30',
    endTime: '10:00',
  });
  await call('POST', 'terms', 422, {
    academicYear: '2027/2028',
    semester: 1,
    startsOn: '2027-02-30',
    endsOn: '2027-03-10',
  });
  await call('POST', 'terms', 409, {
    academicYear: '2027/2028',
    semester: 1,
    startsOn: '2026-09-07',
    endsOn: '2026-10-10',
  });
});

test('Этап 6. Аккаунт, временный пароль, сброс, блокировка, защита последнего администратора', async () => {
  await enableFullAccounts();
  const admin = await login('ADMIN');
  const call = catalogClient(admin);
  const adminPath = 'accounts/' + admin.user.id;
  const tag = (await call('GET', adminPath, 200)).tag;
  await call('PATCH', adminPath, 409, { isActive: false }, tag);
  await call('DELETE', adminPath, 409, undefined, tag);
  const data = {
    personId: '5',
    role: 'STUDENT',
    login: 'stage6',
    temporaryPassword: 'Temporary-stage6',
  };
  await call('POST', 'accounts', 422, { ...data, role: 'TEACHER' });
  const created = await call('POST', 'accounts', 201, data);
  const path = 'accounts/' + created.data.id;
  assert.equal(created.data.mustChangePassword, true);
  assert(!JSON.stringify(created.data).includes('asswordHash'));
  await call('POST', 'accounts', 409, { ...data, login: 'stage6-copy' });
  const enter = async (password: string, status: number) => {
    const r = await api.inject({
      method: 'POST',
      url: '/api/v1/session',
      headers: { origin },
      payload: { login: data.login, password },
    });
    assert.equal(r.statusCode, status);

    return String(r.headers['set-cookie']).split(';')[0]!;
  };
  const cookie = await enter(data.temporaryPassword, 200);
  const reset = await call(
    'POST',
    path + '/reset-password',
    200,
    { temporaryPassword: 'Another-stage6' },
    created.tag,
  );
  assert.equal((await api.inject({ url: '/api/v1/session', headers: { cookie } })).statusCode, 401);
  await enter(data.temporaryPassword, 401);
  const active = await enter('Another-stage6', 200);
  const blocked = await call('PATCH', path, 200, { isActive: false }, reset.tag);
  assert.equal(
    (await api.inject({ url: '/api/v1/session', headers: { cookie: active } })).statusCode,
    401,
  );
  await enter('Another-stage6', 401);
  const page = (await call('GET', 'accounts?q=stage6', 200)).data;
  assert.equal(page.items.length, 1);
  assert(!JSON.stringify(page).includes('argon2'));
  await call('DELETE', path, 204, undefined, blocked.tag);
  await call('GET', path, 404);
});

test('Этап 6. Две одновременные правки одной версии сохраняют только одну', async () => {
  await enableFullAccounts();
  const admin = await login('ADMIN');
  const call = catalogClient(admin);
  const created = await call('POST', 'buildings', 201, {
    name: 'Проверка конкуренции',
    address: 'Исходный адрес',
  });
  const path = 'buildings/' + created.data.id;
  const results = await Promise.all(
    ['Адрес 1', 'Адрес 2'].map((address) =>
      api.inject({
        method: 'PATCH',
        url: '/api/v1/catalog/' + path,
        headers: { ...headers(admin), 'if-match': created.tag },
        payload: { address },
      }),
    ),
  );
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 412]);
  const saved = await call('GET', path, 200);
  assert.equal(saved.data.address, results.find((r) => r.statusCode === 200)!.json().address);
  await call('DELETE', path, 204, undefined, saved.tag);
});
