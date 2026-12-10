// Supervises the render workers: one OpenPlayerRender process per Live Source, started as soon as
// the source is added and kept warm in STANDBY so that Play only has to start the pipeline.
//
//   - single-use token handshake (worker id + token from the environment + pid)
//   - heartbeat TTL (default 10 s): no heartbeat -> the process is killed and relaunched
//   - registration timeout: a process that never connects is killed
//   - pipeline-stall watchdog: the pipeline loop must keep ticking while connecting/playing
//   - relaunch with exponential backoff; after maxRestarts within windowMs the source is FAILED
//   - playback resumes automatically after a relaunch if the source was meant to be playing
//
// Node is single-threaded, so unlike the C++ manager this needs no locking; every public method
// runs to completion before the next event is handled.
import { randomBytes, randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import type { EngineName, SourceState, SourceStatus } from '@openplayer/shared';
import type {
  Hello,
  ManagerCommand,
  ProtoLiveSource,
  ProtoLogLevel,
  ProtoOutputSettings,
  ProtoRenderState,
  ProtoRenderStats,
  RenderEvent,
} from './protocol.ts';

export interface SupervisorOptions {
  heartbeatIntervalMs: number;
  heartbeatTtlMs: number;
  registrationTimeoutMs: number;
  stallTimeoutMs: number;
  stopTimeoutMs: number;
  whepTimeoutMs: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  maxRestarts: number;
  restartWindowMs: number;
}

export interface ChildHandle {
  readonly pid: number;
  /** null while running. */
  readonly exitCode: number | null;
  readonly exited: boolean;
  kill(): void;
}

export interface LaunchRequest {
  sourceId: string;
  workerId: string;
  token: string;
  engine: EngineName;
}

export interface ProcessLauncher {
  /** Starts a worker process. Throws if it cannot be started. */
  launch(request: LaunchRequest): ChildHandle;
}

/** The manager's end of one worker's control stream. */
export interface WorkerLink {
  send(command: ManagerCommand): void;
  cancel(): void;
}

export interface SupervisorEvents {
  status(sourceId: string, status: SourceStatus, desiredPlaying: boolean): void;
  stats(sourceId: string, stats: ProtoRenderStats): void;
  log(sourceId: string, level: ProtoLogLevel, message: string, unixMs: number): void;
  encoders(engine: EngineName, encoders: string[]): void;
}

export interface WorkerConfig {
  source: ProtoLiveSource;
  output: ProtoOutputSettings;
  iceUdpPort: number;
  iceAddresses: string[];
}

export class SupervisorError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

// Worker exit code for an unusable configuration (sysexits EX_CONFIG). Not 1: TerminateProcess
// (taskkill /F, crashes reported by some tools) also leaves exit code 1, which must restart.
export const EXIT_CONFIG = 78;

const PIPELINE_ACTIVE = new Set<ProtoRenderState>([
  'RENDER_STATE_CONNECTING',
  'RENDER_STATE_PLAYING',
  'RENDER_STATE_RECONNECTING',
]);

const WORKER_STATE_MAP: Partial<Record<ProtoRenderState, SourceState>> = {
  RENDER_STATE_INITIALIZING: 'starting',
  RENDER_STATE_STANDBY: 'standby',
  RENDER_STATE_CONNECTING: 'connecting',
  RENDER_STATE_PLAYING: 'playing',
  RENDER_STATE_RECONNECTING: 'reconnecting',
  RENDER_STATE_STOPPING: 'stopping',
  RENDER_STATE_ERROR: 'error',
};

interface PendingWhep {
  resolve(answer: { sessionId: string; sdp: string }): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

interface Entry {
  sourceId: string;
  config: WorkerConfig;
  engine: EngineName; // engine for the next launch
  desiredPlaying: boolean;
  removing: boolean;
  respawnOnExit: boolean; // engine change: relaunch as soon as the current process exits
  state: SourceState;
  message: string;
  restarts: number;
  recentRestarts: number[];
  respawnAt: number | null;

  // Current process
  workerId: string;
  token: string;
  tokenUsed: boolean;
  process: ChildHandle | null;
  processEngine: EngineName | null;
  link: WorkerLink | null;
  spawnedAt: number;
  lastHeartbeat: number;
  lastTickUnixMs: number;
  lastTickChangedAt: number;
  workerState: ProtoRenderState;
  stopRequestedAt: number | null; // Shutdown sent
  killReason: string;
  whep: Map<string, PendingWhep>;
}

const fmtSeconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

function tokenMatches(expected: string, actual: string): boolean {
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(actual).digest();
  return timingSafeEqual(a, b);
}

export class Supervisor {
  readonly #opts: SupervisorOptions;
  readonly #launcher: ProcessLauncher;
  readonly #events: SupervisorEvents;
  readonly #now: () => number;
  readonly #entries = new Map<string, Entry>();
  readonly #byWorker = new Map<string, string>(); // worker id -> source id
  #shuttingDown = false;

  constructor(opts: SupervisorOptions, launcher: ProcessLauncher, events: SupervisorEvents, now: () => number = Date.now) {
    this.#opts = opts;
    this.#launcher = launcher;
    this.#events = events;
    this.#now = now;
  }

  // -------------------------------------------------------------------------------------------
  // Commands (from the source service)
  // -------------------------------------------------------------------------------------------

  /** A source was added (or the manager started): launch its worker in standby. */
  add(sourceId: string, config: WorkerConfig, engine: EngineName, desiredPlaying = false): void {
    if (this.#entries.has(sourceId)) throw new Error(`source ${sourceId} already supervised`);
    const e: Entry = {
      sourceId,
      config,
      engine,
      desiredPlaying,
      removing: false,
      respawnOnExit: false,
      state: 'starting',
      message: '',
      restarts: 0,
      recentRestarts: [],
      respawnAt: null,
      workerId: '',
      token: '',
      tokenUsed: false,
      process: null,
      processEngine: null,
      link: null,
      spawnedAt: 0,
      lastHeartbeat: 0,
      lastTickUnixMs: 0,
      lastTickChangedAt: 0,
      workerState: 'RENDER_STATE_UNSPECIFIED',
      stopRequestedAt: null,
      killReason: '',
      whep: new Map(),
    };
    this.#entries.set(sourceId, e);
    this.#spawn(e);
  }

  /** New source or output configuration. A playing worker restarts its pipeline with it. */
  update(sourceId: string, config: WorkerConfig): void {
    const e = this.#get(sourceId);
    e.config = config;
    if (e.link) this.#send(e, { configure: this.#configure(e) });
  }

  /** The source was deleted: stop its worker for good. */
  remove(sourceId: string): void {
    const e = this.#entries.get(sourceId);
    if (!e) return;
    e.removing = true;
    e.desiredPlaying = false;
    e.respawnAt = null;
    e.respawnOnExit = false;
    if (!e.process) {
      this.#release(e);
      this.#entries.delete(sourceId);
      return;
    }
    this.#requestShutdown(e, 'source removed');
  }

  play(sourceId: string): void {
    const e = this.#get(sourceId);
    e.desiredPlaying = true;
    if (!e.process && e.respawnAt === null) {
      // FAILED (gave up relaunching): an explicit Play starts over.
      e.restarts = 0;
      e.recentRestarts = [];
      this.#spawn(e);
      return;
    }
    if (e.link && e.tokenUsed && !e.stopRequestedAt) this.#send(e, { play: {} });
    // Otherwise Play is sent as soon as the (re)launched worker connects.
    this.#emit(e);
  }

  stop(sourceId: string, reason = 'stopped by user'): void {
    const e = this.#get(sourceId);
    e.desiredPlaying = false;
    if (e.state === 'failed' || e.state === 'restarting') {
      this.#emit(e);
      return;
    }
    if (e.process && e.processEngine !== e.engine) {
      // The global engine changed while this source was playing: relaunch with the new engine.
      e.respawnOnExit = true;
      this.#requestShutdown(e, 'switching engine');
      return;
    }
    if (e.link && e.tokenUsed) this.#send(e, { stop: { reason } });
    this.#emit(e);
  }

  /** Global engine change: idle workers are relaunched now, playing ones when they stop. */
  setEngine(engine: EngineName): void {
    for (const e of this.#entries.values()) {
      e.engine = engine;
      if (e.removing || !e.process || e.processEngine === engine) continue;
      if (e.desiredPlaying) continue;
      e.respawnOnExit = true;
      this.#requestShutdown(e, 'switching engine');
    }
  }

  /** Forwards a browser's WHEP offer to the worker; resolves with the SDP answer. */
  whepOffer(sourceId: string, sdp: string): Promise<{ sessionId: string; sdp: string }> {
    const e = this.#entries.get(sourceId);
    if (!e) return Promise.reject(new SupervisorError(404, 'source not found'));
    if (!e.link || !e.tokenUsed || e.stopRequestedAt) {
      return Promise.reject(new SupervisorError(503, 'the render process is not ready yet'));
    }
    if (!PIPELINE_ACTIVE.has(e.workerState)) {
      return Promise.reject(new SupervisorError(409, 'the source is not playing'));
    }
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        e.whep.delete(requestId);
        reject(new SupervisorError(504, 'the render process did not answer the WebRTC offer in time'));
      }, this.#opts.whepTimeoutMs);
      timer.unref?.();
      e.whep.set(requestId, { resolve, reject, timer });
      this.#send(e, { whepOffer: { requestId, sdp } });
    });
  }

  whepDelete(sourceId: string, sessionId: string): void {
    const e = this.#entries.get(sourceId);
    if (e?.link) this.#send(e, { whepDelete: { sessionId } });
  }

  status(sourceId: string): SourceStatus | null {
    const e = this.#entries.get(sourceId);
    return e ? this.#statusOf(e) : null;
  }

  has(sourceId: string): boolean {
    return this.#entries.has(sourceId);
  }

  get size(): number {
    return this.#entries.size;
  }

  // -------------------------------------------------------------------------------------------
  // Worker protocol (from the gRPC server)
  // -------------------------------------------------------------------------------------------

  /**
   * Validates a worker's Hello (known worker id, unused token, matching pid). Returns the
   * commands to send first, or null to reject the connection.
   */
  attachWorker(hello: Hello, link: WorkerLink): ManagerCommand[] | null {
    const sourceId = this.#byWorker.get(hello.workerId);
    const e = sourceId ? this.#entries.get(sourceId) : undefined;
    if (!e || e.workerId !== hello.workerId) return null;
    if (e.tokenUsed || !e.process || e.process.pid !== hello.pid || !tokenMatches(e.token, hello.token)) return null;
    e.tokenUsed = true;
    e.link = link;
    const now = this.#now();
    e.lastHeartbeat = now;
    e.lastTickChangedAt = now;
    e.workerState = 'RENDER_STATE_INITIALIZING';
    if (hello.encoders.length > 0 && e.processEngine) this.#events.encoders(e.processEngine, hello.encoders);

    const commands: ManagerCommand[] = [{ configure: this.#configure(e) }];
    if (e.stopRequestedAt) commands.push({ shutdown: { reason: e.removing ? 'source removed' : 'switching engine' } });
    else if (e.desiredPlaying) commands.push({ play: {} });
    this.#emit(e);
    return commands;
  }

  onWorkerEvent(workerId: string, ev: RenderEvent): void {
    const sourceId = this.#byWorker.get(workerId);
    const e = sourceId ? this.#entries.get(sourceId) : undefined;
    if (!e || !e.tokenUsed) return;
    const now = this.#now();
    switch (ev.event) {
      case 'heartbeat': {
        e.lastHeartbeat = now;
        const tick = ev.heartbeat.lastPipelineTickUnixMs;
        if (tick !== e.lastTickUnixMs) {
          e.lastTickUnixMs = tick;
          e.lastTickChangedAt = now;
        }
        if (ev.heartbeat.state !== 'RENDER_STATE_UNSPECIFIED' && ev.heartbeat.state !== e.workerState) {
          this.#workerState(e, ev.heartbeat.state, e.message);
        }
        break;
      }
      case 'state':
        e.lastHeartbeat = now;
        e.lastTickChangedAt = now;
        this.#workerState(e, ev.state.state, ev.state.message);
        break;
      case 'stats':
        this.#events.stats(e.sourceId, ev.stats.stats);
        break;
      case 'log':
        this.#events.log(e.sourceId, ev.log.level, ev.log.message, ev.log.unixMs || Date.now());
        break;
      case 'whepAnswer': {
        const p = e.whep.get(ev.whepAnswer.requestId);
        if (!p) break;
        e.whep.delete(ev.whepAnswer.requestId);
        clearTimeout(p.timer);
        if (ev.whepAnswer.error || !ev.whepAnswer.sdp) {
          p.reject(new SupervisorError(ev.whepAnswer.error.includes('viewer') ? 429 : 502, ev.whepAnswer.error || 'empty answer'));
        } else {
          p.resolve({ sessionId: ev.whepAnswer.sessionId, sdp: ev.whepAnswer.sdp });
        }
        break;
      }
      default:
        break;
    }
  }

  detachWorker(workerId: string, link: WorkerLink): void {
    const sourceId = this.#byWorker.get(workerId);
    const e = sourceId ? this.#entries.get(sourceId) : undefined;
    if (!e || e.link !== link) return;
    e.link = null;
    this.#failWhep(e, 'render process disconnected');
    // The process is reaped in tick(): a worker that lost its connection exits by itself, and the
    // heartbeat TTL catches one that does not.
  }

  // -------------------------------------------------------------------------------------------
  // Watchdogs
  // -------------------------------------------------------------------------------------------

  /** Runs the watchdogs, reaps exited processes and performs scheduled relaunches. */
  tick(): void {
    const now = this.#now();
    for (const e of [...this.#entries.values()]) {
      if (e.process?.exited) {
        this.#handleExit(e);
        continue;
      }
      if (e.process) {
        if (e.killReason) continue; // already killed, waiting for the exit
        if (e.stopRequestedAt !== null) {
          if (now - e.stopRequestedAt > this.#opts.stopTimeoutMs) {
            this.#kill(e, `did not exit within ${fmtSeconds(this.#opts.stopTimeoutMs)}`);
          }
        } else if (!e.tokenUsed) {
          if (now - e.spawnedAt > this.#opts.registrationTimeoutMs) {
            this.#kill(e, `render process did not connect within ${fmtSeconds(this.#opts.registrationTimeoutMs)}`);
          }
        } else if (now - e.lastHeartbeat > this.#opts.heartbeatTtlMs) {
          this.#kill(e, `no heartbeat for ${fmtSeconds(this.#opts.heartbeatTtlMs)}`);
        } else if (PIPELINE_ACTIVE.has(e.workerState) && now - e.lastTickChangedAt > this.#opts.stallTimeoutMs) {
          this.#kill(e, `pipeline hung for ${fmtSeconds(this.#opts.stallTimeoutMs)}`);
        }
      } else if (e.respawnAt !== null && now >= e.respawnAt) {
        e.respawnAt = null;
        this.#spawn(e);
      }
    }
  }

  /** Stops every worker (manager shutdown). Resolves when all have exited or were killed. */
  async shutdown(timeoutMs: number): Promise<void> {
    this.#shuttingDown = true;
    for (const e of this.#entries.values()) {
      e.respawnAt = null;
      e.respawnOnExit = false;
      e.removing = true;
      if (e.process) this.#requestShutdown(e, 'manager shutting down');
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      this.tick();
      if ([...this.#entries.values()].every((e) => !e.process)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    for (const e of this.#entries.values()) e.process?.kill();
    this.#entries.clear();
    this.#byWorker.clear();
  }

  // -------------------------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------------------------

  #get(sourceId: string): Entry {
    const e = this.#entries.get(sourceId);
    if (!e) throw new SupervisorError(404, 'source not found');
    return e;
  }

  #configure(e: Entry) {
    return {
      source: e.config.source,
      output: e.config.output,
      heartbeatIntervalMs: this.#opts.heartbeatIntervalMs,
      iceUdpPort: e.config.iceUdpPort,
      iceAddresses: e.config.iceAddresses,
    };
  }

  #send(e: Entry, command: ManagerCommand): void {
    try {
      e.link?.send(command);
    } catch {
      // A broken stream is noticed through detach / heartbeat TTL.
    }
  }

  #spawn(e: Entry): void {
    e.workerId = randomUUID();
    e.token = randomBytes(32).toString('hex');
    e.tokenUsed = false;
    e.link = null;
    e.stopRequestedAt = null;
    e.killReason = '';
    e.respawnOnExit = false;
    e.workerState = 'RENDER_STATE_UNSPECIFIED';
    e.lastTickUnixMs = 0;
    e.spawnedAt = this.#now();
    try {
      e.process = this.#launcher.launch({ sourceId: e.sourceId, workerId: e.workerId, token: e.token, engine: e.engine });
      e.processEngine = e.engine;
    } catch (err) {
      e.process = null;
      e.processEngine = null;
      this.#scheduleRestart(e, `cannot start the render process: ${(err as Error).message}`);
      return;
    }
    this.#byWorker.set(e.workerId, e.sourceId);
    this.#setState(e, 'starting', `render process started (pid ${e.process.pid}, ${e.engine})`);
  }

  #requestShutdown(e: Entry, reason: string): void {
    if (!e.process || e.stopRequestedAt !== null) return;
    e.stopRequestedAt = this.#now();
    // Not connected yet: it gets Shutdown right after its Hello (see attachWorker), or the stop
    // timeout kills it.
    if (e.link && e.tokenUsed) this.#send(e, { shutdown: { reason } });
    if (!e.removing) this.#setState(e, 'stopping', reason);
  }

  #kill(e: Entry, reason: string): void {
    if (!e.process) return;
    e.killReason = reason;
    e.process.kill();
    e.link?.cancel();
    this.#events.log(e.sourceId, 'LOG_LEVEL_WARNING', `killing render process pid ${e.process.pid}: ${reason}`, Date.now());
  }

  #release(e: Entry): void {
    if (e.link) e.link.cancel();
    this.#failWhep(e, 'render process exited');
    this.#byWorker.delete(e.workerId);
    e.link = null;
    e.process = null;
    e.processEngine = null;
    e.workerId = '';
    e.token = '';
    e.tokenUsed = false;
    e.stopRequestedAt = null;
  }

  #failWhep(e: Entry, message: string): void {
    for (const p of e.whep.values()) {
      clearTimeout(p.timer);
      p.reject(new SupervisorError(503, message));
    }
    e.whep.clear();
  }

  #handleExit(e: Entry): void {
    const code = e.process?.exitCode ?? -1;
    const killReason = e.killReason;
    const shutdownRequested = e.stopRequestedAt !== null;
    const lastMessage = e.message;
    this.#release(e);

    if (e.removing) {
      this.#entries.delete(e.sourceId);
      return;
    }
    if (e.respawnOnExit) {
      this.#spawn(e);
      return;
    }
    if (!killReason && code === EXIT_CONFIG) {
      e.desiredPlaying = false;
      e.respawnAt = null;
      this.#setState(e, 'failed', `render process rejected its configuration${lastMessage ? `: ${lastMessage}` : ''}`);
      return;
    }
    const reason = killReason || (shutdownRequested ? 'render process exited' : `render process exited unexpectedly (code ${code})`);
    this.#scheduleRestart(e, reason);
  }

  #scheduleRestart(e: Entry, reason: string): void {
    if (this.#shuttingDown) return;
    const now = this.#now();
    e.recentRestarts = e.recentRestarts.filter((t) => now - t <= this.#opts.restartWindowMs);
    if (e.recentRestarts.length >= this.#opts.maxRestarts) {
      e.desiredPlaying = false;
      e.respawnAt = null;
      this.#setState(
        e,
        'failed',
        `giving up after ${e.recentRestarts.length} restarts within ${fmtSeconds(this.#opts.restartWindowMs)}; last error: ${reason}`,
      );
      return;
    }
    const backoff = Math.min(this.#opts.initialBackoffMs * 2 ** Math.min(e.recentRestarts.length, 20), this.#opts.maxBackoffMs);
    e.recentRestarts.push(now);
    e.restarts++;
    e.respawnAt = now + backoff;
    this.#setState(e, 'restarting', `${reason}; restarting in ${fmtSeconds(backoff)}`);
  }

  #workerState(e: Entry, state: ProtoRenderState, message: string): void {
    e.workerState = state;
    if (e.stopRequestedAt !== null) {
      e.message = message; // the manager owns the visible state while shutting the worker down
      return;
    }
    const mapped = WORKER_STATE_MAP[state];
    if (mapped) this.#setState(e, mapped, message);
  }

  #setState(e: Entry, state: SourceState, message: string): void {
    e.state = state;
    e.message = message;
    this.#emit(e);
  }

  #emit(e: Entry): void {
    if (this.#shuttingDown) return;
    this.#events.status(e.sourceId, this.#statusOf(e), e.desiredPlaying);
  }

  #statusOf(e: Entry): SourceStatus {
    return {
      state: e.state,
      message: e.message,
      restarts: e.restarts,
      pid: e.process?.pid ?? null,
      engine: e.processEngine,
      updatedAt: new Date().toISOString(),
    };
  }
}
