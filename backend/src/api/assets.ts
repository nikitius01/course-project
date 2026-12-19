import type { FastifyInstance } from 'fastify';
import { readFileSync, readdirSync } from 'node:fs';

export function registerAssets(api: FastifyInstance, demo = false) {
  const publicRoute = { config: { public: true } };
  const html = readFileSync('frontend/dist/index.html', 'utf8').replace(
    'data-demo="false"',
    'data-demo="' + demo + '"',
  );
  const types: Record<string, string> = {
    js: 'text/javascript',
    css: 'text/css',
    woff2: 'font/woff2',
    svg: 'image/svg+xml',
  };
  for (const name of readdirSync('frontend/dist/assets')) {
    const content = readFileSync('frontend/dist/assets/' + name);

    api.get('/assets/' + name, publicRoute, (_, reply) =>
      reply.type(types[name.split('.').pop()!] ?? 'application/octet-stream').send(content),
    );
  }

  api.get('/*', publicRoute, (req, reply) => {
    if (req.url.startsWith('/api/') || req.url.startsWith('/assets/')) {
      return reply.code(404).send({ code: 'NOT_FOUND' });
    }

    return reply
      .header(
        'content-security-policy',
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
      )
      .type('text/html; charset=utf-8')
      .send(html);
  });
}
