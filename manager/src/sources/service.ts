// Live Sources: persistence, validation, secrets, play/stop and the link to the supervisor.
import type { FastifyBaseLogger } from 'fastify';
import {
  buildSourceUrl,
  LiveSourceSchema,
  type EngineName,
  type LiveSourceConfig,
  type LogEntry,
  type ServerMessage,
  type Settings,
  type SourceStats,
  type SourceStatus,
  type SourceView,
} from '@openplayer/shared';
import type { LiveSourceRow } from '../db/schema.ts';
import { badRequest, conflict, HttpError, notFound } from '../errors.ts';
import type { ProtoLiveSource, ProtoLogLevel, ProtoRenderStats, ProtoSourceType, ProtoSrtMode } from '../render/protocol.ts';
import { SupervisorError, type Supervisor, type SupervisorEvents, type WorkerConfig } from '../render/supervisor.ts';
import { newId, type SecretBox } from '../security/crypto.ts';
import type { SettingsService } from '../settings/service.ts';
import type { SourceRepository } from './repository.ts';

export interface EventPublisher {
  publish(message: ServerMessage): void;
}

interface Secrets {
  srtPassphrase?: string;
  whepToken?: string;
}

interface Runtime {
  desiredPlaying: boolean | null;
  status: SourceStatus;
  stats: SourceStats | null;
  logs: LogEntry[];
}

const MAX_LOG_LINES = 300;

const TYPE_TO_PROTO: Record<LiveSourceConfig['type'], ProtoSourceType> = {
  srt: 'SOURCE_TYPE_SRT',
  webrtc: 'SOURCE_TYPE_WEBRTC',
  rtmp: 'SOURCE_TYPE_RTMP',
  rtsp: 'SOURCE_TYPE_RTSP',
  udp: 'SOURCE_TYPE_UDP',
  hls: 'SOURCE_TYPE_HLS',
};
const SRT_MODE_TO_PROTO: Record<LiveSourceConfig['srt']['mode'], ProtoSrtMode> = {
  caller: 'SRT_MODE_CALLER',
  listener: 'SRT_MODE_LISTENER',
  rendezvous: 'SRT_MODE_RENDEZVOUS',
};
const LOG_LEVELS: Record<ProtoLogLevel, LogEntry['level']> = {
  LOG_LEVEL_UNSPECIFIED: 'info',
  LOG_LEVEL_DEBUG: 'debug',
  LOG_LEVEL_INFO: 'info',
  LOG_LEVEL_WARNING: 'warning',
  LOG_LEVEL_ERROR: 'error',
};

export interface SourceServiceDeps {
  repo: SourceRepository;
  settings: SettingsService;
  secrets: SecretBox;
  events: EventPublisher;
  logger: FastifyBaseLogger;
  limits: { maxSources: number; maxPlaying: number };
}

export class SourceService implements SupervisorEvents {
  readonly #d: SourceServiceDeps;
  #supervisor: Supervisor | null = null;
  readonly #runtime = new Map<string, Runtime>();
  readonly #slots = new Map<string, number>();
  // Serializes play requests so concurrent clicks from several browsers cannot exceed the limit.
  #playQueue: Promise<unknown> = Promise.resolve();

  constructor(deps: SourceServiceDeps) {
    this.#d = deps;
  }

  setSupervisor(supervisor: Supervisor): void {
    this.#supervisor = supervisor;
  }

  get #sup(): Supervisor {
    if (!this.#supervisor) throw new Error('supervisor not attached');
    return this.#supervisor;
  }

  /** Launches a standby worker for every configured source (manager start). */
  async startAll(): Promise<void> {
    const settings = this.#d.settings.get();
    for (const row of await this.#d.repo.list()) {
      this.#slots.set(row.id, row.slot);
      this.#sup.add(row.id, this.#workerConfig(row, settings), settings.engine, row.desired_state === 'playing');
    }
  }

  // -------------------------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------------------------

  async list(): Promise<SourceView[]> {
    return (await this.#d.repo.list()).map((r) => this.#view(r));
  }

  async get(id: string): Promise<SourceView> {
    return this.#view(await this.#d.repo.get(id));
  }

  logs(id: string): LogEntry[] {
    return this.#runtime.get(id)?.logs ?? [];
  }

  exists(id: string): boolean {
    return this.#runtime.has(id) || this.#sup.has(id);
  }

  // -------------------------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------------------------

  async create(input: unknown): Promise<SourceView> {
    const config = LiveSourceSchema.parse(input);
    if ((await this.#d.repo.count()) >= this.#d.limits.maxSources) {
      throw conflict(`at most ${this.#d.limits.maxSources} Live Sources can be configured`);
    }
    const secrets: Secrets = {};
    if (config.srt.passphrase) secrets.srtPassphrase = config.srt.passphrase;
    if (config.webrtc.bearerToken) secrets.whepToken = config.webrtc.bearerToken;
    const now = Date.now();
    const row: LiveSourceRow = {
      id: newId(),
      name: config.name,
      type: config.type,
      config_json: JSON.stringify(stripSecrets(config)),
      secret_enc: this.#seal(secrets),
      desired_state: 'stopped',
      slot: await this.#d.repo.freeSlot(),
      created_at: now,
      updated_at: now,
    };
    await this.#d.repo.insert(row);
    this.#slots.set(row.id, row.slot);
    const settings = this.#d.settings.get();
    // Pre-start the render process now, so that Play later only has to start the pipeline.
    this.#sup.add(row.id, this.#workerConfig(row, settings), settings.engine);
    this.#d.events.publish({ type: 'sources_changed' });
    return this.#view(row);
  }

  async update(id: string, input: unknown): Promise<SourceView> {
    const row = await this.#d.repo.get(id);
    const config = LiveSourceSchema.parse(input);
    const secrets = this.#open(row.secret_enc);
    // undefined = keep, null = remove, string = replace.
    if (config.srt.passphrase === null) delete secrets.srtPassphrase;
    else if (config.srt.passphrase !== undefined) secrets.srtPassphrase = config.srt.passphrase;
    if (config.webrtc.bearerToken === null) delete secrets.whepToken;
    else if (config.webrtc.bearerToken !== undefined) secrets.whepToken = config.webrtc.bearerToken;

    await this.#d.repo.update(id, {
      name: config.name,
      type: config.type,
      config_json: JSON.stringify(stripSecrets(config)),
      secret_enc: this.#seal(secrets),
    });
    const updated = await this.#d.repo.get(id);
    this.#sup.update(id, this.#workerConfig(updated, this.#d.settings.get()));
    this.#d.events.publish({ type: 'sources_changed' });
    return this.#view(updated);
  }

  async remove(id: string): Promise<void> {
    await this.#d.repo.remove(id);
    this.#sup.remove(id);
    this.#runtime.delete(id);
    this.#slots.delete(id);
    this.#d.events.publish({ type: 'sources_changed' });
  }

  play(id: string): Promise<SourceView> {
    const run = this.#playQueue.then(async () => {
      const row = await this.#d.repo.get(id);
      if (row.desired_state !== 'playing') {
        const playing = (await this.#d.repo.list()).filter((r) => r.desired_state === 'playing').length;
        if (playing >= this.#d.limits.maxPlaying) {
          throw conflict(`at most ${this.#d.limits.maxPlaying} sources can play at the same time; stop one first`);
        }
        await this.#d.repo.setDesired(id, 'playing');
      }
      this.#call(() => this.#sup.play(id));
      return this.get(id);
    });
    this.#playQueue = run.catch(() => undefined);
    return run;
  }

  async stop(id: string): Promise<SourceView> {
    await this.#d.repo.get(id);
    await this.#d.repo.setDesired(id, 'stopped');
    this.#call(() => this.#sup.stop(id));
    return this.get(id);
  }

  async whepOffer(id: string, sdp: string): Promise<{ sessionId: string; sdp: string }> {
    if (!sdp.startsWith('v=0')) throw badRequest('body must be an SDP offer');
    try {
      return await this.#sup.whepOffer(id, sdp);
    } catch (e) {
      if (e instanceof SupervisorError) throw new HttpError(e.statusCode, e.message);
      throw e;
    }
  }

  whepDelete(id: string, sessionId: string): void {
    if (!this.#sup.has(id)) throw notFound('source not found');
    this.#sup.whepDelete(id, sessionId);
  }

  /** Output or network settings changed: reconfigure every worker. */
  async applySettings(settings: Settings): Promise<void> {
    for (const row of await this.#d.repo.list()) {
      if (this.#sup.has(row.id)) this.#sup.update(row.id, this.#workerConfig(row, settings));
    }
  }

  setEngine(engine: EngineName): void {
    this.#sup.setEngine(engine);
  }

  // -------------------------------------------------------------------------------------------
  // SupervisorEvents
  // -------------------------------------------------------------------------------------------

  status(sourceId: string, status: SourceStatus, desiredPlaying: boolean): void {
    this.#rt(sourceId).status = status;
    if (status.state !== 'playing' && status.state !== 'reconnecting' && status.state !== 'connecting') {
      this.#rt(sourceId).stats = null;
    }
    const desired = desiredPlaying ? 'playing' : 'stopped';
    const rt = this.#rt(sourceId);
    // The supervisor gave up (FAILED) or the worker rejected its configuration: persist that
    // playback stopped, so the next manager start does not retry it.
    if (rt.desiredPlaying === true && !desiredPlaying) {
      void this.#d.repo.setDesired(sourceId, 'stopped').catch(() => undefined);
    }
    rt.desiredPlaying = desiredPlaying;
    this.#d.events.publish({ type: 'status', sourceId, status, desiredState: desired });
  }

  stats(sourceId: string, stats: ProtoRenderStats): void {
    const s: SourceStats = { ...stats };
    this.#rt(sourceId).stats = s;
    this.#d.events.publish({ type: 'stats', sourceId, stats: s });
  }

  log(sourceId: string, level: ProtoLogLevel, message: string, unixMs: number): void {
    const entry: LogEntry = { time: new Date(unixMs).toISOString(), level: LOG_LEVELS[level], message };
    const logs = this.#rt(sourceId).logs;
    logs.push(entry);
    if (logs.length > MAX_LOG_LINES) logs.splice(0, logs.length - MAX_LOG_LINES);
    this.#d.events.publish({ type: 'log', sourceId, entry });
  }

  encoders(engine: EngineName, encoders: string[]): void {
    this.#d.settings.setEncoders(engine, encoders);
  }

  // -------------------------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------------------------

  #call(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      if (e instanceof SupervisorError) throw new HttpError(e.statusCode, e.message);
      throw e;
    }
  }

  #rt(id: string): Runtime {
    let rt = this.#runtime.get(id);
    if (!rt) {
      rt = {
        desiredPlaying: null,
        status: { state: 'starting', message: '', restarts: 0, pid: null, engine: null, updatedAt: new Date().toISOString() },
        stats: null,
        logs: [],
      };
      this.#runtime.set(id, rt);
    }
    return rt;
  }

  #seal(secrets: Secrets): string | null {
    return Object.keys(secrets).length > 0 ? this.#d.secrets.encrypt(JSON.stringify(secrets)) : null;
  }

  #open(box: string | null): Secrets {
    if (!box) return {};
    try {
      return JSON.parse(this.#d.secrets.decrypt(box)) as Secrets;
    } catch (e) {
      this.#d.logger.error({ err: e }, 'cannot decrypt source secrets (was secret.key replaced?)');
      return {};
    }
  }

  #workerConfig(row: LiveSourceRow, settings: Settings): WorkerConfig {
    const config = JSON.parse(row.config_json) as LiveSourceConfig;
    const secrets = this.#open(row.secret_enc);
    const source: ProtoLiveSource = {
      id: row.id,
      name: row.name,
      type: TYPE_TO_PROTO[config.type],
      url: buildSourceUrl(config.type, config.address),
      srt: {
        mode: SRT_MODE_TO_PROTO[config.srt.mode],
        passphrase: secrets.srtPassphrase ?? '',
        pbkeylen: config.srt.pbkeylen,
        streamId: config.srt.streamId,
        latencyMs: config.srt.latencyMs,
      },
      webrtc: { bearerToken: secrets.whepToken ?? '' },
      rtsp: { tcp: config.rtsp.tcp },
      udp: { multicastInterface: config.udp.multicastInterface },
    };
    return {
      source,
      output: { ...settings.output },
      iceUdpPort: settings.network.iceUdpPortBase + row.slot,
      iceAddresses: settings.network.iceAddresses,
    };
  }

  #view(row: LiveSourceRow): SourceView {
    const config = JSON.parse(row.config_json) as LiveSourceConfig;
    const secrets = this.#open(row.secret_enc);
    const rt = this.#rt(row.id);
    const supStatus = this.#supervisor?.status(row.id);
    return {
      id: row.id,
      name: row.name,
      type: config.type,
      address: config.address,
      url: buildSourceUrl(config.type, config.address),
      srt: {
        mode: config.srt.mode,
        hasPassphrase: !!secrets.srtPassphrase,
        pbkeylen: config.srt.pbkeylen,
        streamId: config.srt.streamId,
        latencyMs: config.srt.latencyMs,
      },
      webrtc: { hasBearerToken: !!secrets.whepToken },
      rtsp: config.rtsp,
      udp: config.udp,
      slot: row.slot,
      desiredState: row.desired_state,
      status: supStatus ?? rt.status,
      stats: rt.stats,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }
}

function stripSecrets(config: LiveSourceConfig): LiveSourceConfig {
  const { passphrase: _p, ...srt } = config.srt;
  const { bearerToken: _t, ...webrtc } = config.webrtc;
  return { ...config, srt: srt as LiveSourceConfig['srt'], webrtc: webrtc as LiveSourceConfig['webrtc'] };
}
