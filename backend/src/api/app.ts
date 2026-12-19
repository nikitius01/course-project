import Fastify from 'fastify';
import type { PreviewRequest } from '../../../shared/calendar.ts';
import { preview } from '../application/preview.ts';
import { CalendarViolation } from '../domain/calendar.ts';

const date = { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' };
function record(properties: Record<string, unknown>) {
  return { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };
}
const body = record({
  term: record({ startsOn: date, endsOn: date }),
  pattern: {
    oneOf: [
      record({ kind: { const: 'once' }, date }),
      record({ kind: { const: 'weekly' }, dayOfWeek: { type: 'integer' },
               weekType: { enum: ['ALL', 'ODD', 'EVEN'] } })
    ]
  }
});

export function createApi() {
  const api = Fastify({
    bodyLimit: 16_384,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } }
  });
  api.get('/health/live', async () => ({ status: 'ok' }));
  // Stateless calculator only. It never reads a schedule or accepts a database ID.
  api.post<{ Body: PreviewRequest }>('/api/v1/calendar/preview', {
    schema: { body }
  }, async (request, reply) => {
    try {
      return preview(request.body);
    } catch (error) {
      if (error instanceof CalendarViolation)
        return reply.code(422).send(error.detail);
      throw error;
    }
  });
  return api;
}
