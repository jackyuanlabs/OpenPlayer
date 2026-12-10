// gRPC server (RenderControl) that every OpenPlayerRender process dials into on 127.0.0.1.
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import type { FastifyBaseLogger } from 'fastify';
import { PROTO_LOADER_OPTIONS, renderProtoPath, type ManagerCommand, type RenderEvent } from './protocol.ts';
import type { Supervisor, WorkerLink } from './supervisor.ts';

type Call = grpc.ServerDuplexStream<RenderEvent, ManagerCommand>;

export class RenderServer {
  readonly #protoDir: string;
  readonly #log: FastifyBaseLogger;
  #supervisor: Supervisor | null = null;
  #server: grpc.Server | null = null;
  readonly #calls = new Set<Call>();

  constructor(opts: { protoDir: string; logger: FastifyBaseLogger }) {
    this.#protoDir = opts.protoDir;
    this.#log = opts.logger.child({ component: 'render-server' });
  }

  setSupervisor(supervisor: Supervisor): void {
    this.#supervisor = supervisor;
  }

  /** Listens on 127.0.0.1 (ephemeral port unless given); resolves with the bound port. */
  async start(port = 0): Promise<number> {
    const def = protoLoader.loadSync(renderProtoPath(this.#protoDir), {
      ...PROTO_LOADER_OPTIONS,
      includeDirs: [this.#protoDir],
    });
    const pkg = grpc.loadPackageDefinition(def) as any;
    const service = pkg.openplayer.v1.RenderControl.service as grpc.ServiceDefinition;

    this.#server = new grpc.Server({
      'grpc.keepalive_permit_without_calls': 1,
      'grpc.http2.min_ping_interval_without_data_ms': 5_000,
      // WHEP offers/answers are a few KB; leave room for large SDPs.
      'grpc.max_receive_message_length': 4 * 1024 * 1024,
    });
    this.#server.addService(service, { Connect: (call: Call) => this.#onConnect(call) });
    const bound = await new Promise<number>((resolve, reject) =>
      this.#server!.bindAsync(`127.0.0.1:${port}`, grpc.ServerCredentials.createInsecure(), (err, p) =>
        err ? reject(err) : resolve(p),
      ),
    );
    this.#log.info({ port: bound }, 'render control server listening');
    return bound;
  }

  async stop(): Promise<void> {
    for (const c of this.#calls) c.end();
    this.#calls.clear();
    const server = this.#server;
    this.#server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        server.forceShutdown();
        resolve();
      }, 2000);
      server.tryShutdown(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  #onConnect(call: Call): void {
    const supervisor = this.#supervisor;
    if (!supervisor) {
      call.emit('error', { code: grpc.status.UNAVAILABLE, details: 'not ready' });
      return;
    }
    this.#calls.add(call);
    let workerId: string | null = null;
    let closed = false;

    const link: WorkerLink = {
      send: (command) => {
        if (!closed) call.write(command);
      },
      cancel: () => {
        if (closed) return;
        closed = true;
        call.end();
      },
    };

    const finish = () => {
      if (workerId) supervisor.detachWorker(workerId, link);
      closed = true;
      this.#calls.delete(call);
    };

    call.on('data', (ev: RenderEvent) => {
      if (workerId === null) {
        if (ev.event !== 'hello') {
          closed = true;
          call.emit('error', { code: grpc.status.FAILED_PRECONDITION, details: 'Hello must be the first message' });
          return;
        }
        const commands = supervisor.attachWorker(ev.hello, link);
        if (!commands) {
          this.#log.warn({ workerId: ev.hello.workerId, pid: ev.hello.pid }, 'rejected render worker');
          closed = true;
          call.emit('error', { code: grpc.status.UNAUTHENTICATED, details: 'unknown worker or invalid token' });
          return;
        }
        workerId = ev.hello.workerId;
        this.#log.info({ workerId, pid: ev.hello.pid, engine: ev.hello.engine, version: ev.hello.version }, 'render worker connected');
        for (const c of commands) link.send(c);
        return;
      }
      supervisor.onWorkerEvent(workerId, ev);
    });
    call.on('end', () => {
      finish();
      call.end();
    });
    call.on('error', () => finish());
    call.on('cancelled', () => finish());
  }
}
