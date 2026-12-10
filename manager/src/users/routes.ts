import type { FastifyInstance } from 'fastify';
import { CreateUserSchema, UpdateUserSchema } from '@openplayer/shared';
import { currentUser, requireAdmin } from '../auth/plugin.ts';
import type { SessionStore } from '../auth/sessions.ts';
import { badRequest } from '../errors.ts';
import type { EventHub } from '../events/hub.ts';
import { toUserView, type UserRepository } from './repository.ts';

export interface UserRouteDeps {
  users: UserRepository;
  sessions: SessionStore;
  hub: EventHub;
}

/** Account management (administrators only). */
export async function userRoutes(app: FastifyInstance, deps: UserRouteDeps): Promise<void> {
  const opts = { preHandler: requireAdmin };

  app.get('/api/admin/users', opts, async () => (await deps.users.list()).map(toUserView));

  app.post('/api/admin/users', opts, async (req, reply) => {
    const input = CreateUserSchema.parse(req.body);
    const user = await deps.users.create(input);
    req.log.info({ userId: user.id, by: currentUser(req).id }, 'user created');
    reply.code(201);
    return toUserView(user);
  });

  app.patch<{ Params: { id: string } }>('/api/admin/users/:id', opts, async (req) => {
    const me = currentUser(req);
    const changes = UpdateUserSchema.parse(req.body);
    if (req.params.id === me.id && (changes.disabled === true || (changes.role && changes.role !== 'admin'))) {
      throw badRequest('you cannot disable or demote your own account');
    }
    const user = await deps.users.update(req.params.id, changes);
    if (changes.disabled === true || changes.password !== undefined || changes.role !== undefined) {
      await deps.sessions.destroyAllForUser(user.id);
      deps.hub.disconnectUser(user.id);
    }
    req.log.info({ userId: user.id, by: me.id, fields: Object.keys(changes) }, 'user updated');
    return toUserView(user);
  });

  app.delete<{ Params: { id: string } }>('/api/admin/users/:id', opts, async (req, reply) => {
    const me = currentUser(req);
    if (req.params.id === me.id) throw badRequest('you cannot delete your own account');
    await deps.users.remove(req.params.id);
    deps.hub.disconnectUser(req.params.id);
    req.log.info({ userId: req.params.id, by: me.id }, 'user deleted');
    reply.code(204);
  });
}
