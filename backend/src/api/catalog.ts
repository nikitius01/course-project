import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { resources, checkId, bodySchema, temporary, validateFields } from '../domain/catalog.ts';
import { Catalog } from '../infrastructure/catalog.ts';
import { hashPassword } from '../infrastructure/passwords.ts';
import type { Database } from '../infrastructure/database.ts';
import { AppError } from '../domain/errors.ts';

type Body = Record<string, unknown>;
type Params = { id: string; disciplineId: string };
type Query = { q?: string; cursor?: string; limit?: string; facultyId?: string; course?: string };

const version = (req: FastifyRequest) => req.headers['if-match'];

function send(reply: FastifyReply, result: Awaited<ReturnType<Catalog['get']>> | null) {
  if (!result) {
    return reply.code(204).send();
  }

  return reply.header('etag', result.tag).send(result.item);
}

async function passwordFields(password: string) {
  return { passwordHash: await hashPassword(password), mustChangePassword: true };
}

export function registerCatalog(api: FastifyInstance, db: Database) {
  const store = new Catalog(db);
  for (const r of resources) {
    const accounts = r.path === 'accounts';
    const base = accounts ? '/api/v1/accounts' : '/api/v1/catalog/' + r.path;
    const item = base + '/:id';
    const write = { permission: accounts ? 'accounts.manage' : 'catalog.write' } as const;
    const read = r.private ? write : ({ permission: 'catalog.read' } as const);
    const key = (params: Params) => checkId(params.id, r.path === 'time-slots');

    api.get<{ Querystring: Query }>(
      base,
      {
        config: read,
        schema: {
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: {
              q: { type: 'string', maxLength: 180, pattern: '^[^\\x00]*$' },
              cursor: { type: 'string' },
              ...(r.path === 'groups'
                ? {
                    facultyId: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
                    course: { type: 'string', pattern: '^[1-6]$' },
                  }
                : {}),
              limit: { type: 'string', pattern: '^([1-9][0-9]?|100)$' },
            },
          },
        },
      },
      async (req) => {
        const { q = '', limit = '30', cursor } = req.query;
        const { facultyId, course } = req.query;
        return store.list(
          r,
          q,
          Number(limit),
          cursor === undefined ? '0' : checkId(cursor),
          facultyId && checkId(facultyId),
          course,
        );
      },
    );

    api.get<{ Params: Params }>(item, { config: read }, async (req, reply) =>
      send(reply, await store.get(r, key(req.params))),
    );

    api.post<{ Body: Body }>(
      base,
      { config: write, schema: { body: bodySchema(r, true) } },
      async (req, reply) => {
        validateFields(req.body);
        const { temporaryPassword, ...data } = req.body;
        if (accounts) {
          Object.assign(data, await passwordFields(temporaryPassword as string));
        }

        const result = await store.write(r, req.auth!.tokenHash, 'create', data);

        return send(reply.code(201), result);
      },
    );

    api.patch<{ Params: Params; Body: Body }>(
      item,
      { config: write, schema: { body: bodySchema(r, false) } },
      async (req, reply) => {
        validateFields(req.body);
        return send(
          reply,
          await store.write(
            r,
            req.auth!.tokenHash,
            'update',
            req.body,
            key(req.params),
            version(req),
          ),
        );
      },
    );

    api.delete<{ Params: Params }>(item, { config: write }, async (req, reply) =>
      send(
        reply,
        await store.write(r, req.auth!.tokenHash, 'delete', {}, key(req.params), version(req)),
      ),
    );
    if (accounts) {
      api.post<{ Params: Params; Body: { temporaryPassword: string } }>(
        item + '/reset-password',
        {
          config: write,
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['temporaryPassword'],
              properties: { temporaryPassword: temporary },
            },
          },
        },
        async (req, reply) => {
          validateFields(req.body);
          const data = await passwordFields(req.body.temporaryPassword);

          return send(
            reply,
            await store.write(
              r,
              req.auth!.tokenHash,
              'update',
              data,
              key(req.params),
              version(req),
            ),
          );
        },
      );
    }
    if (r.path === 'teachers') {
      const link = item + '/disciplines/:disciplineId';
      for (const method of ['PUT', 'DELETE'] as const) {
        api.route<{ Params: Params }>({
          method,
          url: link,
          config: write,
          handler: async (req, reply) => {
            const result = await store.write(
              r,
              req.auth!.tokenHash,
              method === 'PUT' ? 'grant' : 'revoke',
              {},
              key(req.params),
              version(req),
              checkId(req.params.disciplineId),
            );
            if (method === 'DELETE') {
              return reply.code(204).send();
            }

            return send(reply, result);
          },
        });
      }
    }
  }
}
