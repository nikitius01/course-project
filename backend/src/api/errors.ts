import type { FastifyInstance } from 'fastify';
import { AppError } from '../domain/errors.ts';
import { CalendarViolation } from '../domain/calendar.ts';

export function installErrorHandler(api: FastifyInstance) {
  api.setErrorHandler((error: Error & { code?: string; validation?: unknown; statusCode?: number }, request, reply) => {
    if (error instanceof AppError) return reply.code(error.status).send({ code: error.code, message: error.message });
    if (error instanceof CalendarViolation) return reply.code(422).send(error.detail);
    if (error.validation || error.statusCode === 400)
      return reply.code(400).send({ code: 'BAD_REQUEST', message: 'Неверная структура запроса.' });
    if (error.statusCode === 413) return reply.code(413).send({ code: 'BODY_TOO_LARGE', message: 'Запрос слишком большой.' });
    if (error.statusCode === 415) return reply.code(415).send({ code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Требуется application/json.' });
    const sql = {
      '23505': [409, 'ALREADY_EXISTS', 'Запись уже существует.'],
      '23503': [409, 'RELATED_RECORDS', 'Операции препятствуют связанные записи.'],
      '23514': [422, 'INVALID_DATA', 'Нарушено ограничение данных.'],
      '22P02': [422, 'INVALID_DATA', 'Неверный формат значения.']
    } as const;
    if (error.code && Object.hasOwn(sql, error.code)) {
      const [status, code, message] = sql[error.code as keyof typeof sql];
      return reply.code(status).send({ code, message });
    }
    if (error.code === 'P0001' && error.message === 'LAST_ADMIN_REQUIRED')
      return reply.code(409).send({ code: 'LAST_ADMIN_REQUIRED', message: 'Нельзя отключить последнего активного администратора.' });
    if (error.code === 'P0001' && error.message === 'ACCOUNT_PROFILE_REQUIRED')
      return reply.code(422).send({ code: 'ACCOUNT_PROFILE_REQUIRED', message: 'Активной учётной записи требуется соответствующий профиль.' });
    if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', '57P01', '57P03', '53300'].includes(error.code ?? ''))
      return reply.code(503).send({ code: 'DATABASE_UNAVAILABLE', message: 'База данных временно недоступна.' });
    // Never log a driver error, SQL, request body, password or cookie.
    api.log.error({ requestId: request.id, code: 'INTERNAL_ERROR' }, 'Ошибка выполнения запроса');
    return reply.code(500).send({ code: 'INTERNAL_ERROR', message: 'Внутренняя ошибка сервера.' });
  });
  api.setNotFoundHandler((_request, reply) => reply.code(404).send({ code: 'NOT_FOUND', message: 'Объект не найден.' }));
}
