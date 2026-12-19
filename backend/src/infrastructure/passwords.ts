import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';

function derive(password: string, nonce: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2(
      'argon2id',
      {
        message: Buffer.from(password, 'utf8'),
        nonce,
        memory: 65536,
        passes: 3,
        parallelism: 1,
        tagLength: 32,
      },
      (error, digest) => (error ? reject(error) : resolve(digest)),
    );
  });
}

export async function hashPassword(password: string) {
  const nonce = randomBytes(16);
  const digest = await derive(password, nonce);

  return (
    '$argon2id$v=19$m=65536,t=3,p=1$' +
    nonce.toString('base64').replace(/=+$/, '') +
    '$' +
    digest.toString('base64').replace(/=+$/, '')
  );
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  // Принимаем только формат и параметры хеша, заданные в миграциях.
  // Значение из базы не должно менять алгоритм или бесконтрольно увеличивать затраты на вычисления.
  const parts =
    /^\$argon2id\$v=19\$m=65536,t=3,p=1\$([A-Za-z0-9+/]{22})\$([A-Za-z0-9+/]{43})$/.exec(encoded);
  if (!parts) {
    return false;
  }

  const digest = await derive(password, Buffer.from(parts[1]!, 'base64'));
  const expected = Buffer.from(parts[2]!, 'base64');

  return expected.length === digest.length && timingSafeEqual(expected, digest);
}
