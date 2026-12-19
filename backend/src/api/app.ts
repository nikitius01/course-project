import { registerPublication } from './publication.ts';
import { registerGeneration } from './generation.ts';
import { registerPlanning } from './planning.ts';
import { registerCalendar } from './calendar.ts';
import { registerCatalog } from './catalog.ts';
import Fastify, { LogController } from 'fastify';
import type { FastifyLoggerOptions } from 'fastify';
import { randomBytes } from 'node:crypto';
import type { PreviewRequest } from '../../../shared/calendar.ts';
import { preview } from '../application/preview.ts';
import { AuthService } from '../application/auth.ts';
import { authorize } from '../domain/access.ts';
import { AppError, unauthenticated } from '../domain/errors.ts';
import type { Config } from '../infrastructure/config.ts';
import type { Database } from '../infrastructure/database.ts';
import { PgAuthRepository } from '../infrastructure/auth-repository.ts';
import { hashPassword, verifyPassword } from '../infrastructure/passwords.ts';
import { installErrorHandler } from './errors.ts';
import {
  cookieName,
  readToken,
  tokenHash,
  csrfFor,
  setSessionCookie,
  checkOrigin,
  checkCsrf,
  LoginLimiter,
} from './security.ts';

const date = { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' };
const password = { type: 'string', minLength: 1, maxLength: 128 };

function record(properties: Record<string, unknown>) {
  return {
    type: 'object',
    additionalProperties: false,
    required: Object.keys(properties),
    properties,
  };
}

const body = record({
  term: record({ startsOn: date, endsOn: date }),
  pattern: {
    oneOf: [
      record({ kind: { const: 'once' }, date }),
      record({
        kind: { const: 'weekly' },
        dayOfWeek: { type: 'integer' },
        weekType: { enum: ['ALL', 'ODD', 'EVEN'] },
      }),
    ],
  },
});

type HttpConfig = Pick<
  Config,
  'origin' | 'secureCookie' | 'sessionTtlSeconds' | 'loginLimit' | 'loginWindowMs'
>;

export function createApi(
  options: {
    database?: Database;
    config?: HttpConfig;
    logger?: boolean | FastifyLoggerOptions;
  } = {},
) {
  const config: HttpConfig = options.config ?? {
    origin: 'http://127.0.0.1:3000',
    secureCookie: false,
    sessionTtlSeconds: 28_800,
    loginLimit: 10,
    loginWindowMs: 60_000,
  };
  const db = options.database;
  const auth = db
    ? new AuthService(
        new PgAuthRepository(db),
        { hash: hashPassword, verify: verifyPassword },
        hashPassword(randomBytes(32).toString('hex')),
      )
    : null;
  const service = () => {
    if (!auth) {
      throw new AppError(503, 'DATABASE_UNAVAILABLE', 'База данных временно недоступна.');
    }

    return auth;
  };
  const limiter = new LoginLimiter();
  const api = Fastify({
    bodyLimit: 16_384,
    logger: options.logger ?? false,
    logController: new LogController({ disableRequestLogging: true }),
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  api.decorateRequest('auth', null);
  installErrorHandler(api);
  api.addHook('onRequest', async (request, reply) => {
    reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff');
    if (request.routeOptions.config.public) {
      if (request.method === 'POST') {
        checkOrigin(request, config.origin);
        limiter.consume(request.ip, config.loginLimit, config.loginWindowMs, reply);
      }

      return;
    }

    const token = readToken(request, cookieName(config));
    if (!token) {
      throw unauthenticated();
    }

    const digest = tokenHash(token);
    const user = await service().authenticate(digest);
    request.auth = { user, tokenHash: digest, csrfToken: csrfFor(token) };
    if (user.mustChangePassword && !request.routeOptions.config.allowTemporaryPassword) {
      throw new AppError(403, 'PASSWORD_CHANGE_REQUIRED', 'Сначала смените временный пароль.');
    }

    const permission = request.routeOptions.config.permission;
    if (permission) {
      authorize(user, permission);
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      checkOrigin(request, config.origin);
      checkCsrf(request, request.auth.csrfToken);
      if (request.url.split('?')[0] === '/api/v1/me/password') {
        limiter.consume('password:' + request.ip, config.loginLimit, config.loginWindowMs, reply);
      }
    }
  });
  api.addHook('onResponse', async (request, reply) => {
    api.log.info(
      {
        requestId: request.id,
        method: request.method,
        route: request.routeOptions.url,
        status: reply.statusCode,
        elapsedMs: reply.elapsedTime,
      },
      'HTTP',
    );
  });
  api.addHook('onClose', async () => {
    if (db) {
      await db.close();
    }
  });

  api.get('/health/live', { config: { public: true } }, async () => ({ status: 'ok' }));

  api.get('/health/ready', { config: { public: true } }, async () => {
    if (!db) {
      throw new AppError(503, 'DATABASE_UNAVAILABLE', 'База данных временно недоступна.');
    }

    await db.query('SELECT 1');

    return { status: 'ok' };
  });

  api.post<{ Body: { login: string; password: string } }>(
    '/api/v1/session',
    {
      config: { public: true },
      schema: {
        body: record({ login: { type: 'string', minLength: 1, maxLength: 60 }, password }),
      },
    },
    async (request, reply) => {
      const token = randomBytes(32).toString('hex');
      const user = await service().login(
        request.body.login,
        request.body.password,
        tokenHash(token),
        new Date(Date.now() + config.sessionTtlSeconds * 1000),
      );
      setSessionCookie(reply, config, token);

      return { user, csrfToken: csrfFor(token) };
    },
  );

  api.get('/api/v1/session', { config: { allowTemporaryPassword: true } }, async (request) => ({
    user: request.auth!.user,
    csrfToken: request.auth!.csrfToken,
  }));

  api.delete(
    '/api/v1/session',
    { config: { allowTemporaryPassword: true } },
    async (request, reply) => {
      await service().logout(request.auth!.tokenHash);
      setSessionCookie(reply, config, null);

      return reply.code(204).send();
    },
  );

  api.put<{ Body: { currentPassword: string; newPassword: string } }>(
    '/api/v1/me/password',
    {
      config: { allowTemporaryPassword: true },
      schema: { body: record({ currentPassword: password, newPassword: password }) },
    },
    async (request, reply) => {
      await service().changePassword(
        request.auth!.user,
        request.auth!.tokenHash,
        request.body.currentPassword,
        request.body.newPassword,
      );
      setSessionCookie(reply, config, null);

      return { passwordChanged: true, reauthenticationRequired: true };
    },
  );

  api.post<{ Body: PreviewRequest }>(
    '/api/v1/calendar/preview',
    {
      config: { permission: 'planning.manage' },
      schema: { body },
    },
    async (request) => preview(request.body),
  );
  if (db) {
    registerCatalog(api, db);
    registerCalendar(api, db);
    registerPlanning(api, db);
    registerGeneration(api, db);
    registerPublication(api, db);
  }

  return api;
}
