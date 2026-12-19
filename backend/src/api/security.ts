import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest, FastifyReply } from 'fastify';
import type { UserProfile } from '../../../shared/auth.ts';
import type { Permission } from '../domain/access.ts';
import { AppError } from '../domain/errors.ts';
import type { Config } from '../infrastructure/config.ts';

export type AuthContext = { user: UserProfile; tokenHash: Buffer; csrfToken: string };

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthContext | null;
  }
  interface FastifyContextConfig {
    public?: boolean;
    allowTemporaryPassword?: boolean;
    permission?: Permission;
  }
}

export const tokenHash = (token: string) => createHash('sha256').update(token, 'ascii').digest();

export const csrfFor = (token: string) =>
  createHmac('sha256', token).update('schedule.csrf.v1').digest('hex');

export const cookieName = (config: Pick<Config, 'secureCookie'>) =>
  config.secureCookie ? '__Host-schedule_session' : 'schedule_session';

export function readToken(request: FastifyRequest, name: string) {
  const values = (request.headers.cookie ?? '')
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c.startsWith(name + '='))
    .map((c) => c.slice(name.length + 1));
  return values.length === 1 && /^[a-f0-9]{64}$/.test(values[0]!) ? values[0]! : null;
}

export function setSessionCookie(
  reply: FastifyReply,
  config: Pick<Config, 'secureCookie' | 'sessionTtlSeconds'>,
  token: string | null,
) {
  const attributes = [
    `${cookieName(config)}=${token ?? ''}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${token ? config.sessionTtlSeconds : 0}`,
  ];

  if (config.secureCookie) {
    attributes.push('Secure');
  }

  reply.header('set-cookie', attributes.join('; '));
}

export function checkOrigin(request: FastifyRequest, origin: string) {
  if (request.headers.origin !== origin) {
    throw new AppError(403, 'ORIGIN_REJECTED', 'Источник запроса не разрешён.');
  }
}

export function checkCsrf(request: FastifyRequest, expected: string) {
  const value = request.headers['x-csrf-token'];
  if (
    typeof value !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value) ||
    !timingSafeEqual(Buffer.from(value, 'hex'), Buffer.from(expected, 'hex'))
  ) {
    throw new AppError(403, 'CSRF_REJECTED', 'Обновите страницу и повторите действие.');
  }
}

// Лимит запросов действует отдельно для каждого IP. Fastify не доверяет заголовкам прокси.
export class LoginLimiter {
  private readonly attempts = new Map<string, { count: number; until: number }>();

  consume(key: string, limit: number, windowMs: number, reply: FastifyReply) {
    const now = Date.now();
    for (const [ip, entry] of this.attempts) {
      if (entry.until <= now) {
        this.attempts.delete(ip);
      }
    }

    let entry = this.attempts.get(key);
    if (!entry) {
      if (this.attempts.size >= 10_000) {
        throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Повторите попытку позже.');
      }

      entry = { count: 0, until: now + windowMs };
      this.attempts.set(key, entry);
    }
    if (++entry.count > limit) {
      reply.header('retry-after', Math.max(1, Math.ceil((entry.until - now) / 1000)));
      throw new AppError(429, 'TOO_MANY_ATTEMPTS', 'Слишком много попыток. Повторите позже.');
    }
  }
}
