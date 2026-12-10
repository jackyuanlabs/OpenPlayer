import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import WebSocket from 'ws';
import type { Role, ServerMessage } from '@openplayer/shared';
import { buildApp, type App, type AppOptions } from '../src/app.ts';
import { configFromObject } from '../src/config.ts';
import { PROTO_LOADER_OPTIONS, renderProtoPath, type ProtoRenderState } from '../src/render/protocol.ts';
import type { ChildHandle, LaunchRequest, ProcessLauncher } from '../src/render/supervisor.ts';

export const PROTO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../proto');

export interface TestEnv {
  service: App;
  launcher: FakeRenderLauncher;
  httpPort: number;
  baseUrl: string;
  close(): Promise<void>;
}

export interface StartOptions {
  /** Extra buildApp options (firewall, restart). */
  app?: Partial<AppOptions>;
  /** Runs after buildApp and before listen (e.g. to save settings that apply at start-up). */
  beforeListen?: (service: App) => Promise<void>;
}

export async function startApp(overrides: Record<string, unknown> = {}, opts: StartOptions = {}): Promise<TestEnv> {
  const dir = mkdtempSync(path.join(tmpdir(), 'op-manager-'));
  const config = configFromObject(
    {
      http: { host: '127.0.0.1', port: 0, insecureHttp: true },
      dataDir: dir,
      webDist: '',
      protoDir: PROTO_DIR,
      watchdog: { heartbeatIntervalMs: 200, heartbeatTtlMs: 1500, stopTimeoutMs: 1000, whepTimeoutMs: 2000 },
      restart: { initialBackoffMs: 100, maxBackoffMs: 500 },
      ...overrides,
    },
    dir,
  );
  const launcher = new FakeRenderLauncher();
  const service = await buildApp(config, { dbFile: ':memory:', logger: false, launcher, tickIntervalMs: 50, ...opts.app });
  await opts.beforeListen?.(service);
  const { httpPort } = await service.listen();
  return {
    service,
    launcher,
    httpPort,
    baseUrl: `http://127.0.0.1:${httpPort}`,
    async close() {
      await service.close();
      launcher.closeAll();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function createUser(env: TestEnv, username: string, role: Role, password = 'correct-horse-battery'): Promise<Client> {
  await env.service.users.create({ username, password, role });
  return Client.login(env, username, password);
}

/** A logged-in browser-like client (session cookie + CSRF header). */
export class Client {
  readonly env: TestEnv;
  cookie = '';
  csrf = '';

  constructor(env: TestEnv) {
    this.env = env;
  }

  static async login(env: TestEnv, username: string, password: string): Promise<Client> {
    const c = new Client(env);
    const res = await c.request('POST', '/api/auth/login', { username, password });
    if (res.status !== 200) throw new Error(`login failed: ${res.status}`);
    return c;
  }

  async request(method: string, url: string, body?: unknown, opts: { csrf?: boolean; contentType?: string } = {}) {
    const headers: Record<string, string> = {};
    const raw = typeof body === 'string';
    if (body !== undefined) headers['content-type'] = opts.contentType ?? 'application/json';
    if (this.cookie) headers.cookie = this.cookie;
    if (this.csrf && opts.csrf !== false) headers['x-csrf-token'] = this.csrf;
    const res = await fetch(this.env.baseUrl + url, {
      method,
      headers,
      body: body === undefined ? undefined : raw ? (body as string) : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie?.startsWith('op_session=')) this.cookie = setCookie.split(';')[0]!;
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (json?.csrfToken) this.csrf = json.csrfToken;
    return { status: res.status, body: json, text, headers: res.headers };
  }

  async connectEvents(): Promise<EventsClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${this.env.httpPort}/api/events`, {
      headers: { cookie: this.cookie, origin: this.env.baseUrl },
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
      ws.once('unexpected-response', (_req, res) => reject(new Error(`ws upgrade rejected: ${res.statusCode}`)));
    });
    return new EventsClient(ws);
  }
}

export class EventsClient {
  readonly ws: WebSocket;
  readonly messages: ServerMessage[] = [];

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data) => this.messages.push(JSON.parse(data.toString())));
  }

  async waitFor(pred: (m: ServerMessage) => boolean, timeoutMs = 3000): Promise<ServerMessage> {
    return waitUntil(() => this.messages.find(pred), timeoutMs, 'websocket message');
  }

  close(): void {
    this.ws.close();
  }
}

export async function waitUntil<T>(
  fn: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  timeoutMs = 3000,
  what = 'condition',
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ---------------------------------------------------------------------------------------------
// A fake OpenPlayerRender: connects over real gRPC and behaves like a well-mannered worker.
// ---------------------------------------------------------------------------------------------

let nextPid = 40_000;

export class FakeRenderLauncher implements ProcessLauncher {
  address = '';
  readonly workers: FakeWorker[] = [];
  readonly launches: LaunchRequest[] = [];
  /** When false, launched "processes" never connect (registration-timeout tests). */
  connect = true;
  /** When false, workers stop sending heartbeats (TTL tests). */
  heartbeats = true;

  setManagerAddress(address: string): void {
    this.address = address;
  }

  launch(req: LaunchRequest): ChildHandle {
    this.launches.push(req);
    const handle = { pid: ++nextPid, exitCode: null as number | null, exited: false, killed: false, kill: () => {} };
    let worker: FakeWorker | null = null;
    handle.kill = () => {
      handle.killed = true;
      worker?.close();
      handle.exited = true;
      handle.exitCode = 137;
    };
    if (this.connect) {
      worker = new FakeWorker(this.address, req, handle, this.heartbeats);
      this.workers.push(worker);
    }
    return handle;
  }

  forSource(sourceId: string): FakeWorker[] {
    return this.workers.filter((w) => w.req.sourceId === sourceId);
  }

  current(sourceId: string): FakeWorker {
    const list = this.forSource(sourceId);
    return list[list.length - 1]!;
  }

  closeAll(): void {
    for (const w of this.workers) w.close();
  }
}

export class FakeWorker {
  readonly req: LaunchRequest;
  readonly commands: any[] = [];
  readonly client: grpc.Client;
  readonly call: grpc.ClientDuplexStream<any, any>;
  state: ProtoRenderState = 'RENDER_STATE_INITIALIZING';
  #timer: NodeJS.Timeout | null = null;
  #closed = false;
  readonly #handle: { exited: boolean; exitCode: number | null };

  constructor(address: string, req: LaunchRequest, handle: { pid: number; exited: boolean; exitCode: number | null }, heartbeats: boolean) {
    this.req = req;
    this.#handle = handle;
    const def = protoLoader.loadSync(renderProtoPath(PROTO_DIR), { ...PROTO_LOADER_OPTIONS, includeDirs: [PROTO_DIR] });
    const pkg = grpc.loadPackageDefinition(def) as any;
    this.client = new pkg.openplayer.v1.RenderControl(address, grpc.credentials.createInsecure());
    this.call = (this.client as any).Connect();
    this.call.on('data', (c: any) => this.#onCommand(c));
    this.call.on('error', () => undefined);
    this.call.on('end', () => this.close());
    this.call.write({
      hello: {
        workerId: req.workerId,
        token: req.token,
        pid: handle.pid,
        version: 'fake',
        engine: req.engine === 'ffmpeg' ? 'ENGINE_FFMPEG' : 'ENGINE_GSTREAMER',
        encoders: ['fake_h264'],
      },
    });
    let seq = 0;
    if (heartbeats) {
      this.#timer = setInterval(() => {
        if (!this.#closed) {
          this.call.write({
            heartbeat: { seq: ++seq, sentUnixMs: Date.now(), state: this.state, lastPipelineTickUnixMs: Date.now() },
          });
        }
      }, 200);
    }
  }

  kinds(): string[] {
    return this.commands.map((c) => c.command);
  }

  #setState(state: ProtoRenderState, message = ''): void {
    this.state = state;
    this.call.write({ state: { state, message } });
  }

  #onCommand(c: any): void {
    this.commands.push(c);
    switch (c.command) {
      case 'configure':
        if (this.state === 'RENDER_STATE_INITIALIZING') this.#setState('RENDER_STATE_STANDBY', 'ready');
        break;
      case 'play':
        this.#setState('RENDER_STATE_CONNECTING');
        this.#setState('RENDER_STATE_PLAYING');
        this.call.write({ stats: { stats: { videoCodec: 'h264', width: 1920, height: 1080, fpsIn: 30, viewers: 0 } } });
        break;
      case 'stop':
        this.#setState('RENDER_STATE_STANDBY');
        break;
      case 'whepOffer':
        this.call.write({
          whepAnswer: { requestId: c.whepOffer.requestId, sessionId: `sess-${this.commands.length}`, sdp: 'v=0\r\nanswer', error: '' },
        });
        break;
      case 'shutdown':
        this.close();
        this.#handle.exitCode = 0;
        this.#handle.exited = true;
        break;
      default:
        break;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    try {
      this.call.end();
    } catch {
      // ignore
    }
    this.client.close();
  }
}

export const SRT_SOURCE = {
  name: 'Camera 1',
  type: 'srt',
  address: { mode: 'hostport', host: '10.0.0.5', port: 9000, path: '' },
  srt: { mode: 'caller', passphrase: 'very-secret-pass', pbkeylen: 32, streamId: 'cam1', latencyMs: 200 },
};
