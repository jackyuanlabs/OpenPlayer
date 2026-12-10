import { existsSync } from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Server as HttpsServer } from 'node:https';
import { ZodError } from 'zod';
import type { ApiError } from '@openplayer/shared';
import { registerAuth } from './auth/plugin.ts';
import { authRoutes } from './auth/routes.ts';
import { SessionStore } from './auth/sessions.ts';
import type { RestartSetting } from '@openplayer/shared';
import { isSingleExecutable, resolveAppPath, resolvePath, type Config } from './config.ts';
import { openDatabase, type Db } from './db/index.ts';
import { HttpError } from './errors.ts';
import { EventHub } from './events/hub.ts';
import { NetshFirewall, type Firewall } from './firewall.ts';
import { RenderLauncher } from './render/launcher.ts';
import { RenderServer } from './render/server.ts';
import { Supervisor, type ProcessLauncher } from './render/supervisor.ts';
import { SecretBox } from './security/crypto.ts';
import { settingsRoutes } from './settings/routes.ts';
import { SettingsService } from './settings/service.ts';
import { SourceRepository } from './sources/repository.ts';
import { sourceRoutes } from './sources/routes.ts';
import { SourceService } from './sources/service.ts';
import { CertificateStore, type TlsMaterial } from './tls/cert.ts';
import { UserRepository } from './users/repository.ts';
import { userRoutes } from './users/routes.ts';

export interface AppOptions {
  /** Override the database file (tests use ':memory:'). */
  dbFile?: string;
  logger?: FastifyServerOptions['logger'];
  /** Tests inject a fake process launcher instead of starting OpenPlayerRender.exe. */
  launcher?: ProcessLauncher & { setManagerAddress?(address: string): void };
  /** Tests inject a clock for the supervisor's watchdogs. */
  now?: () => number;
  /** Supervisor tick interval (ms); 0 disables the timer (tests call tick() themselves). */
  tickIntervalMs?: number;
  /**
   * Windows Firewall rules (Settings → Security). Default: netsh for the installed executable on
   * Windows, none otherwise (a development run must not open the firewall for node.exe).
   */
  firewall?: Firewall | null;
  /** Restarts the manager (it runs under OpenPlayerService); absent: no restart from the web UI. */
  restart?: () => void;
}

/** What the running service applied when it started; Settings changes after that wait for a restart. */
interface StartupState {
  apiPort: number;
  firewall: { enabled: boolean; publicNetworks: boolean };
  firewallError: string | null;
  warnings: string[];
}

export interface App {
  app: FastifyInstance;
  db: Db;
  users: UserRepository;
  supervisor: Supervisor;
  sources: SourceService;
  settings: SettingsService;
  /** Starts the render control server, the workers and the HTTP(S) server. */
  listen(): Promise<{ httpPort: number; renderPort: number }>;
  close(): Promise<void>;
}

export function defaultRenderPath(): string {
  return path.join(path.dirname(process.execPath), 'OpenPlayerRender.exe');
}

export async function buildApp(config: Config, options: AppOptions = {}): Promise<App> {
  const dataDir = resolvePath(config, config.dataDir);
  const db = await openDatabase(options.dbFile ?? path.join(dataDir, 'openplayer.db'));
  const secrets = SecretBox.load(config.secretKey, dataDir);

  // ---- TLS ------------------------------------------------------------------------------------
  const certs = config.http.insecureHttp
    ? null
    : new CertificateStore(
        dataDir,
        config.http.tls.cert
          ? { cert: resolvePath(config, config.http.tls.cert), key: resolvePath(config, config.http.tls.key) }
          : null,
      );
  let tls: TlsMaterial | null = certs ? await certs.load((m) => console.warn(m)) : null;

  const app = Fastify({
    logger: options.logger ?? { level: 'info' },
    bodyLimit: 256 * 1024,
    ...(tls ? { https: { cert: tls.cert, key: tls.key } } : {}),
  }) as unknown as FastifyInstance;

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        upgradeInsecureRequests: tls ? [] : null,
        // WebRTC media does not go through CSP; blob: for the fullscreen/snapshot helpers.
        imgSrc: ["'self'", 'data:', 'blob:'],
        mediaSrc: ["'self'", 'blob:'],
      },
    },
    hsts: false, // self-signed certificates on LAN addresses: never pin HTTPS for an IP
  });
  await app.register(rateLimit, { global: false });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  // ---- Services -------------------------------------------------------------------------------
  const users = new UserRepository(db.kysely);
  const sessions = new SessionStore(db.kysely, config.session.ttlHours, config.session.idleHours);
  const settings = new SettingsService(db.kysely);
  await settings.load();
  const hub = new EventHub();
  const sources = new SourceService({
    repo: new SourceRepository(db.kysely),
    settings,
    secrets,
    events: hub,
    logger: app.log,
    limits: config.limits,
  });

  const renderPath = config.render.path ? resolvePath(config, config.render.path) : defaultRenderPath();
  const firewall =
    options.firewall !== undefined
      ? options.firewall
      : config.windowsFirewall && process.platform === 'win32' && isSingleExecutable()
        ? new NetshFirewall(process.execPath, renderPath)
        : null;
  const launcher =
    options.launcher ??
    new RenderLauncher({
      renderPath,
      logDir: resolvePath(config, config.render.logDir),
      dataDir,
      logLevel: config.render.logLevel,
    });
  const w = config.watchdog;
  const supervisor = new Supervisor(
    {
      heartbeatIntervalMs: w.heartbeatIntervalMs,
      heartbeatTtlMs: w.heartbeatTtlMs,
      registrationTimeoutMs: w.registrationTimeoutMs,
      stallTimeoutMs: w.stallTimeoutMs,
      stopTimeoutMs: w.stopTimeoutMs,
      whepTimeoutMs: w.whepTimeoutMs,
      initialBackoffMs: config.restart.initialBackoffMs,
      maxBackoffMs: config.restart.maxBackoffMs,
      maxRestarts: config.restart.maxRestarts,
      restartWindowMs: config.restart.windowMs,
    },
    launcher,
    sources,
    options.now,
  );
  sources.setSupervisor(supervisor);
  const renderServer = new RenderServer({ protoDir: resolveAppPath(config, config.protoDir, 'proto'), logger: app.log });
  renderServer.setSupervisor(supervisor);

  // ---- HTTP -----------------------------------------------------------------------------------
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      const body: ApiError = {
        error: 'invalid request',
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      };
      return reply.code(400).send(body);
    }
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message } satisfies ApiError);
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: (err as Error).message } satisfies ApiError);
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'internal error' } satisfies ApiError);
  });

  let httpPort = config.http.port;
  const configuredApiPort = () => settings.get().network.apiPort ?? config.http.port;
  let startup: StartupState | null = null;
  const restartPending = (): RestartSetting[] => {
    if (!startup) return [];
    const pending: RestartSetting[] = [];
    if (configuredApiPort() !== startup.apiPort) pending.push('apiPort');
    const sec = settings.get().security;
    if (firewall && (sec.firewall !== startup.firewall.enabled || sec.firewallPublic !== startup.firewall.publicNetworks)) {
      pending.push('firewall');
    }
    return pending;
  };
  registerAuth(app, { sessions, allowedOrigins: config.allowedOrigins });
  await authRoutes(app, { users, sessions, secureCookie: tls !== null });
  await sourceRoutes(app, { sources });
  await userRoutes(app, { users, sessions, hub });
  await settingsRoutes(app, {
    settings,
    sources,
    hub,
    certs,
    currentTls: () => tls,
    applyTls: (material) => {
      tls = material;
      // Hot-swap: new connections use the new certificate, no restart needed.
      (app.server as HttpsServer).setSecureContext({ cert: material.cert, key: material.key });
    },
    httpsPort: () => httpPort,
    apiPort: configuredApiPort,
    restartPending,
    restart: options.restart ?? null,
    startupWarnings: () => startup?.warnings ?? [],
    firewall: () => ({ managed: firewall !== null, error: startup?.firewallError ?? null }),
    limits: config.limits,
  });
  hub.register(app, { sessions, sources, allowedOrigins: config.allowedOrigins });
  app.get('/api/health', async () => ({ ok: true, sources: supervisor.size, clients: hub.clientCount }));

  // The built web UI (single-page app) from the same origin.
  const webDist = resolveAppPath(config, config.webDist, 'web');
  if (webDist && existsSync(path.join(webDist, 'index.html'))) {
    await app.register(fastifyStatic, { root: webDist, wildcard: true });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.sendFile('index.html');
      return reply.code(404).send({ error: 'not found' } satisfies ApiError);
    });
  } else {
    app.log.warn({ webDist }, 'web UI not built; serving the API only');
  }

  const sessionPurge = setInterval(() => void sessions.purgeExpired().catch(() => undefined), 3_600_000);
  sessionPurge.unref();
  let tickTimer: NodeJS.Timeout | null = null;

  return {
    app,
    db,
    users,
    supervisor,
    sources,
    settings,
    async listen() {
      const renderPort = await renderServer.start();
      if ('setManagerAddress' in launcher && typeof launcher.setManagerAddress === 'function') {
        launcher.setManagerAddress(`127.0.0.1:${renderPort}`);
      }
      const interval = options.tickIntervalMs ?? 200;
      if (interval > 0) tickTimer = setInterval(() => supervisor.tick(), interval);
      await sources.startAll();

      const sec = settings.get().security;
      const state: StartupState = {
        apiPort: configuredApiPort(),
        firewall: { enabled: sec.firewall, publicNetworks: sec.firewallPublic },
        firewallError: null,
        warnings: [],
      };
      if (firewall) {
        try {
          await firewall.apply(state.firewall);
          app.log.info(state.firewall, 'Windows Firewall rules applied');
        } catch (e) {
          state.firewallError = (e as Error).message;
          app.log.error({ err: e }, 'could not apply the Windows Firewall rules');
        }
      }
      try {
        await app.listen({ host: config.http.host, port: state.apiPort });
      } catch (e) {
        // A port chosen in Settings that cannot be used must not lock everyone out: fall back to
        // the installer's port from manager.json.
        if (state.apiPort === config.http.port) throw e;
        const reason = (e as NodeJS.ErrnoException).code === 'EADDRINUSE' ? 'it is used by another program' : (e as Error).message;
        state.warnings.push(`Port ${state.apiPort} could not be used (${reason}); the web interface runs on port ${config.http.port} instead.`);
        app.log.error({ err: e, port: state.apiPort }, `API port unavailable; falling back to ${config.http.port}`);
        await app.listen({ host: config.http.host, port: config.http.port });
      }
      startup = state;
      const addr = app.server.address();
      httpPort = typeof addr === 'object' && addr ? addr.port : state.apiPort;
      return { httpPort, renderPort };
    },
    async close() {
      clearInterval(sessionPurge);
      await app.close();
      await supervisor.shutdown(config.watchdog.stopTimeoutMs);
      if (tickTimer) clearInterval(tickTimer);
      await renderServer.stop();
      await db.close();
    },
  };
}
