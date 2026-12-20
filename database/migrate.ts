import { argon2Sync, createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

export type Dataset = 'a' | 'b' | 'empty';
export type Secrets = Record<string, string>;

export const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export const names = [
  'DB_OWNER_PASSWORD',
  'DB_API_PASSWORD',
  'DB_WORKER_PASSWORD',
  'ADMIN_PASSWORD',
  'DISPATCHER_PASSWORD',
  'TEACHER_PASSWORD',
  'STUDENT_PASSWORD',
];

export const generate = (): Secrets =>
  Object.fromEntries(names.map((k) => [k, randomBytes(20).toString('hex')]));

function passwordHash(password: string): string {
  const nonce = randomBytes(16);
  const digest = argon2Sync('argon2id', {
    message: Buffer.from(password),
    nonce,
    memory: 65536,
    passes: 3,
    parallelism: 1,
    tagLength: 32,
  });
  const base64 = (bytes: Buffer) => bytes.toString('base64').replace(/=+$/, '');

  return '$argon2id$v=19$m=65536,t=3,p=1$' + base64(nonce) + '$' + base64(digest);
}

export const files = readdirSync(new URL('migrations/', import.meta.url))
  .filter((name) => /^\d{3}_.*\.sql$/.test(name))
  .sort();

// Инициализация, обновление и выдача прав проходят в одной транзакции под общей блокировкой.
// Сгенерированные пароли не записываются в файлы миграций.
export function plan(dataset: Dataset, secrets: Secrets): string {
  if (!['a', 'b', 'empty'].includes(dataset)) {
    throw Error('Нужен набор a, b или empty');
  }

  for (const key of names) {
    if (!/^[a-f0-9]{40}$/.test(secrets[key] ?? '')) {
      throw Error('Некорректный ключ ' + key);
    }
  }

  let sql = `BEGIN;
SELECT pg_advisory_xact_lock(134, 400);

CREATE TABLE IF NOT EXISTS public.schema_history (
  name text PRIMARY KEY,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM public.schema_history
    WHERE name = 'dataset' AND checksum <> '${dataset}'
  ) THEN
    RAISE EXCEPTION 'DATASET_MISMATCH';
  END IF;
END $$;
INSERT INTO public.schema_history VALUES ('dataset', '${dataset}', now())
ON CONFLICT DO NOTHING;
`;
  for (const [role, key] of [
    ['timetable_api', 'DB_API_PASSWORD'],
    ['timetable_worker', 'DB_WORKER_PASSWORD'],
  ] as const) {
    sql += `DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN
    CREATE ROLE ${role} LOGIN PASSWORD '${secrets[key]}';
  END IF;
END $$;\n`;
  }

  for (const file of files) {
    let source = read('migrations/' + file);
    if (file.startsWith('001') && dataset !== 'empty') {
      source += '\n' + read('seeds/' + dataset + '.sql');
    }
    if (file.startsWith('002') && dataset !== 'empty') {
      source += '\n' + read('seeds/accounts.sql');
    }

    const checksum = hash(source);
    source = withPasswords(source, secrets);
    sql += `DO $$
BEGIN
  IF EXISTS (
    SELECT FROM public.schema_history
    WHERE name = '${file}' AND checksum <> '${checksum}'
  ) THEN
    RAISE EXCEPTION 'Changed migration: ${file}';
  END IF;
END $$;
SELECT NOT EXISTS(SELECT FROM public.schema_history WHERE name='${file}') AS apply
\\gset
\\if :apply
${source}
INSERT INTO public.schema_history(name,checksum) VALUES ('${file}','${checksum}');
\\endif
`;
  }

  return sql + read('grants.sql') + '\nCOMMIT;\n';
}

function withPasswords(source: string, secrets: Secrets) {
  return source.replace(/@(\w+)_HASH@/g, (_, role: string) =>
    passwordHash(secrets[role + '_PASSWORD']!),
  );
}

export function demoPlan(secrets: Secrets) {
  const snapshot = read('seeds/demo.sql').replace('@ACCOUNTS@', () =>
    withPasswords(read('seeds/accounts.sql'), secrets),
  );

  // Старые демонстрационные тома создавались на наборе А. Сохраняем их контрольные суммы.
  return `
\\set legacy false
SELECT to_regclass('public.schema_history') IS NOT NULL AS installed \\gset
\\if :installed
  SELECT EXISTS (SELECT FROM public.schema_history WHERE name='dataset' AND checksum='a') AS legacy \\gset
\\endif
\\if :legacy
  ${plan('a', secrets)}
\\else
  ${plan('empty', secrets)}
\\endif

-- Новые значения ENUM доступны после фиксации миграций.
BEGIN;
SELECT pg_advisory_xact_lock(134,400);
SELECT NOT EXISTS (SELECT FROM public.schema_history WHERE name='demo') AS initialize,
       NOT :'legacy'::boolean AS load_snapshot \\gset
\\if :initialize
  \\if :load_snapshot
    ${snapshot}
  \\endif
  UPDATE timetable.user_account SET must_change_password=false
    WHERE login IN ('teacher1','admin','student1','dispatcher');
  INSERT INTO public.schema_history(name,checksum) VALUES ('demo','local-preview');
\\endif
COMMIT;`;
}
