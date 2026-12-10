import type { FastifyInstance } from 'fastify';
import { requireAdmin, requireOperator, requireUser } from '../auth/plugin.ts';
import { badRequest } from '../errors.ts';
import type { SourceService } from './service.ts';

type IdParams = { Params: { id: string } };

export async function sourceRoutes(app: FastifyInstance, deps: { sources: SourceService }): Promise<void> {
  const { sources } = deps;

  app.get('/api/sources', { preHandler: requireUser }, async () => sources.list());
  app.get<IdParams>('/api/sources/:id', { preHandler: requireUser }, async (req) => sources.get(req.params.id));
  app.get<IdParams>('/api/sources/:id/logs', { preHandler: requireUser }, async (req) => {
    await sources.get(req.params.id);
    return sources.logs(req.params.id);
  });

  app.post('/api/sources', { preHandler: requireAdmin }, async (req, reply) => {
    const view = await sources.create(req.body);
    req.log.info({ sourceId: view.id, type: view.type }, 'source created');
    reply.code(201);
    return view;
  });
  app.put<IdParams>('/api/sources/:id', { preHandler: requireAdmin }, async (req) => {
    const view = await sources.update(req.params.id, req.body);
    req.log.info({ sourceId: view.id }, 'source updated');
    return view;
  });
  app.delete<IdParams>('/api/sources/:id', { preHandler: requireAdmin }, async (req, reply) => {
    await sources.remove(req.params.id);
    req.log.info({ sourceId: req.params.id }, 'source deleted');
    reply.code(204);
  });

  app.post<IdParams>('/api/sources/:id/play', { preHandler: requireOperator }, async (req) => {
    req.log.info({ sourceId: req.params.id }, 'play');
    return sources.play(req.params.id);
  });
  app.post<IdParams>('/api/sources/:id/stop', { preHandler: requireOperator }, async (req) => {
    req.log.info({ sourceId: req.params.id }, 'stop');
    return sources.stop(req.params.id);
  });

  // ---- WHEP (WebRTC-HTTP Egress Protocol) signalling, RFC 9725 ---------------------------------
  // Every logged-in user (viewers too) may watch. The manager only relays the SDP; media flows
  // directly between the render worker and the browser.
  app.addContentTypeParser('application/sdp', { parseAs: 'string', bodyLimit: 64 * 1024 }, (_req, body, done) =>
    done(null, body),
  );

  app.post<IdParams>(
    '/api/sources/:id/whep',
    { preHandler: requireUser, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (req, reply) => {
      if (typeof req.body !== 'string') throw badRequest('Content-Type must be application/sdp');
      const answer = await sources.whepOffer(req.params.id, req.body);
      reply
        .code(201)
        .header('content-type', 'application/sdp')
        .header('location', `/api/sources/${encodeURIComponent(req.params.id)}/whep/${encodeURIComponent(answer.sessionId)}`);
      return answer.sdp;
    },
  );

  app.delete<{ Params: { id: string; session: string } }>(
    '/api/sources/:id/whep/:session',
    { preHandler: requireUser },
    async (req, reply) => {
      sources.whepDelete(req.params.id, req.params.session);
      reply.code(200);
      return { ok: true };
    },
  );
}
