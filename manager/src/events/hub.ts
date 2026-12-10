import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { ClientMessageSchema, type ServerMessage } from '@openplayer/shared';
import { originAllowed, SESSION_COOKIE } from '../auth/plugin.ts';
import type { SessionStore } from '../auth/sessions.ts';
import { forbidden, unauthorized } from '../errors.ts';
import type { EventPublisher, SourceService } from '../sources/service.ts';

interface Client {
  socket: WebSocket;
  userId: string;
  sessionToken: string;
  logSubscriptions: Set<string>;
}

const MAX_LOG_SUBSCRIPTIONS = 64;

/**
 * WebSocket fan-out to every logged-in browser. OpenPlayer is one shared installation: all
 * clients on the LAN see the same sources, states and statistics, so a Play clicked on one PC
 * shows up on every other PC immediately. Log lines are sent only to clients that subscribed.
 */
export class EventHub implements EventPublisher {
  readonly #clients = new Set<Client>();

  publish(message: ServerMessage): void {
    const data = JSON.stringify(message);
    for (const c of this.#clients) {
      if (message.type === 'log' && !c.logSubscriptions.has(message.sourceId)) continue;
      if (c.socket.readyState === c.socket.OPEN) c.socket.send(data);
    }
  }

  disconnectUser(userId: string): void {
    for (const c of this.#clients) if (c.userId === userId) c.socket.close(4401, 'session ended');
  }

  get clientCount(): number {
    return this.#clients.size;
  }

  register(
    app: FastifyInstance,
    deps: { sessions: SessionStore; sources: SourceService; allowedOrigins: string[] },
  ): void {
    app.get(
      '/api/events',
      {
        websocket: true,
        // Runs before the upgrade: unauthenticated or cross-site upgrades get a plain HTTP error.
        preValidation: async (req) => {
          if (!req.user) throw unauthorized();
          if (!originAllowed(req, deps.allowedOrigins)) throw forbidden('origin not allowed');
        },
      },
      (socket, req) => {
        const client: Client = {
          socket,
          userId: req.user!.id,
          sessionToken: req.cookies[SESSION_COOKIE] ?? '',
          logSubscriptions: new Set(),
        };
        this.#clients.add(client);

        // Keep the connection alive through proxies and re-check the session periodically, so
        // logouts, password changes and disabled accounts take effect on open sockets too.
        const timer = setInterval(async () => {
          const session = await deps.sessions.resolve(client.sessionToken).catch(() => null);
          if (!session || session.user.id !== client.userId) {
            socket.close(4401, 'session ended');
            return;
          }
          socket.ping();
        }, 30_000);

        socket.on('message', (raw) => {
          let msg;
          try {
            msg = ClientMessageSchema.parse(JSON.parse(raw.toString()));
          } catch {
            this.#send(client, { type: 'error', message: 'invalid message' });
            return;
          }
          if (msg.type === 'unsubscribe_logs') {
            client.logSubscriptions.delete(msg.sourceId);
            return;
          }
          if (client.logSubscriptions.size >= MAX_LOG_SUBSCRIPTIONS || !deps.sources.exists(msg.sourceId)) {
            this.#send(client, { type: 'error', message: 'source not found' });
            return;
          }
          client.logSubscriptions.add(msg.sourceId);
          this.#send(client, { type: 'logs', sourceId: msg.sourceId, entries: deps.sources.logs(msg.sourceId) });
        });

        socket.on('close', () => {
          clearInterval(timer);
          this.#clients.delete(client);
        });
      },
    );
  }

  #send(c: Client, m: ServerMessage): void {
    if (c.socket.readyState === c.socket.OPEN) c.socket.send(JSON.stringify(m));
  }
}
