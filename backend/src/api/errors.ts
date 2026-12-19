import type { FastifyInstance } from 'fastify';
import { AppError } from '../domain/errors.ts';
import { CalendarViolation } from '../domain/calendar.ts';

export function installErrorHandler(api: FastifyInstance) {
  api.setErrorHandler(
    (
      error: Error & { code?: string; validation?: unknown; statusCode?: number },
      request,
      reply,
    ) => {
      if (error instanceof AppError) {
        return reply.code(error.status).send({ code: error.code, message: error.message });
      }
      if (error instanceof CalendarViolation) {
        return reply.code(422).send(error.detail);
      }
      if (error.validation || error.statusCode === 400) {
        return reply
          .code(400)
          .send({ code: 'BAD_REQUEST', message: 'Неверная структура запроса.' });
      }
      if (error.statusCode === 413) {
        return reply.code(413).send({ code: 'BODY_TOO_LARGE', message: 'Запрос слишком большой.' });
      }
      if (error.statusCode === 415) {
        return reply
          .code(415)
          .send({ code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Требуется application/json.' });
      }
      if (error.code === '23503' && 'table' in error && typeof error.table === 'string') {
        const dependencies = new Map([
          ['academic_group', 'иерархия групп'],
          ['student', 'состав группы'],
          ['teacher_discipline', 'допуски преподавателей'],
          ['room', 'аудитории'],
          ['study_load', 'учебная нагрузка'],
          ['teacher_block', 'недоступность преподавателя'],
          ['schedule', 'версии расписания'],
          ['schedule_entry', 'занятия расписания'],
          ['schedule_change', 'изменения занятий'],
          ['lesson_occurrence', 'календарь занятий'],
          ['schedule_load_snapshot', 'опубликованная нагрузка'],
          ['audit_event', 'журнал изменений'],
          ['generation_job', 'задания генерации'],
          ['user_account', 'учётные записи'],
        ]);
        const related = dependencies.get(error.table);
        if (related) {
          return reply.code(409).send({
            code: 'RELATED_RECORDS',
            related,
            message: 'Проверьте связанные записи в разделе «' + related + '».',
          });
        }
      }

      const sql = {
        '23P01': [409, 'INTERVAL_OVERLAP', 'Указанный интервал пересекается с существующим.'],
        '22008': [422, 'INVALID_DATE', 'Такой даты не существует.'],
        '22007': [422, 'INVALID_DATE', 'Некорректная дата.'],
        '22003': [422, 'INVALID_NUMBER', 'Значение вне допустимого диапазона.'],
        '23505': [409, 'ALREADY_EXISTS', 'Запись уже существует.'],
        '23503': [409, 'RELATED_RECORDS', 'Операции препятствуют связанные записи.'],
        '23514': [422, 'INVALID_DATA', 'Нарушено ограничение данных.'],
        '22P02': [422, 'INVALID_DATA', 'Неверный формат значения.'],
      } as const;
      if (error.code && Object.hasOwn(sql, error.code)) {
        const [status, code, message] = sql[error.code as keyof typeof sql];
        return reply.code(status).send({ code, message });
      }
      if (error.code === 'P0001') {
        const conflicts = new Map([
          ['Cycle in the academic group hierarchy', 'В иерархии групп образуется цикл.'],
          [
            'ROOM_CAPACITY_OR_EMPTY_GROUP',
            'В расписании останется пустая группа или аудитория без достаточного числа мест.',
          ],
          ['LOAD_OR_ROOM_TYPE', 'Тип аудитории не соответствует опубликованной нагрузке.'],
          ['HISTORY_CHANGED', 'Нельзя изменить прошедшие занятия. Повторите проверку.'],
          ['PLAN_MISMATCH', 'Итоговые занятия не соответствуют плану.'],
          ['STALE_LOAD', 'Изменились строки учебной нагрузки.'],
          ['UNRESOLVED_CHANGES', 'Проверьте решения по изменениям.'],
          ['INVALID_DECISION', 'Укажите исходную пару или причину исключения.'],
          ['EMPTY_CHANGE', 'Новое назначение совпадает с исходным.'],
          ['STALE_OR_INVALID_DRAFT', 'Обновите версии черновиков.'],
          ['TEACHER_UNAVAILABLE', 'Преподаватель недоступен.'],
          ['TERM_IN_USE', 'По семестру уже опубликовано расписание.'],
          ['SLOT_IN_USE', 'Это время используется действующими занятиями.'],
          ['NO_TEACHER_PERMISSION', 'Допуск используется действующим расписанием.'],
        ]);
        const message = conflicts.get(error.message);
        if (message) {
          return reply.code(409).send({
            code: error.message.startsWith('Cycle') ? 'GROUP_CYCLE' : error.message,
            message,
          });
        }
      }
      if (error.code === 'P0001' && error.message === 'LAST_ADMIN_REQUIRED') {
        return reply.code(409).send({
          code: 'LAST_ADMIN_REQUIRED',
          message: 'Нельзя отключить последнего активного администратора.',
        });
      }
      if (error.code === 'P0001' && error.message === 'ACCOUNT_PROFILE_REQUIRED') {
        return reply.code(422).send({
          code: 'ACCOUNT_PROFILE_REQUIRED',
          message: 'Активной учётной записи требуется соответствующий профиль.',
        });
      }
      if (
        ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', '57P01', '57P03', '53300'].includes(
          error.code ?? '',
        )
      ) {
        return reply
          .code(503)
          .send({ code: 'DATABASE_UNAVAILABLE', message: 'База данных временно недоступна.' });
      }
      // Не записываем в журнал ошибки драйвера, SQL, тело запроса, пароли и куки.
      api.log.error({ requestId: request.id, code: 'INTERNAL_ERROR' }, 'Ошибка выполнения запроса');

      return reply
        .code(500)
        .send({ code: 'INTERNAL_ERROR', message: 'Внутренняя ошибка сервера.' });
    },
  );
  api.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ code: 'NOT_FOUND', message: 'Объект не найден.' }),
  );
}
