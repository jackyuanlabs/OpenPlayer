import { beforeEach, describe, expect, it } from 'vitest';
import type { SourceStatus } from '@openplayer/shared';
import type { ManagerCommand, ProtoRenderState } from '../src/render/protocol.ts';
import {
  EXIT_CONFIG,
  Supervisor,
  type ChildHandle,
  type LaunchRequest,
  type ProcessLauncher,
  type SupervisorEvents,
  type WorkerConfig,
  type WorkerLink,
} from '../src/render/supervisor.ts';

class FakeProcess implements ChildHandle {
  exitCode: number | null = null;
  exited = false;
  killed = false;
  readonly pid: number;
  constructor(pid: number) {
    this.pid = pid;
  }
  kill(): void {
    this.killed = true;
    this.exit(137);
  }
  exit(code: number): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
  }
}

class FakeLauncher implements ProcessLauncher {
  readonly launched: { req: LaunchRequest; proc: FakeProcess }[] = [];
  fail = false;
  #pid = 1000;
  launch(req: LaunchRequest): ChildHandle {
    if (this.fail) throw new Error('boom');
    const proc = new FakeProcess(++this.#pid);
    this.launched.push({ req, proc });
    return proc;
  }
  get last() {
    return this.launched.at(-1)!;
  }
}

class FakeLink implements WorkerLink {
  readonly sent: ManagerCommand[] = [];
  cancelled = false;
  send(c: ManagerCommand): void {
    this.sent.push(c);
  }
  cancel(): void {
    this.cancelled = true;
  }
  kinds(): string[] {
    return this.sent.map((c) => Object.keys(c)[0]!);
  }
}

class RecordingEvents implements SupervisorEvents {
  readonly statuses: { id: string; status: SourceStatus; desired: boolean }[] = [];
  readonly logs: string[] = [];
  encodersSeen: string[] = [];
  status(id: string, status: SourceStatus, desired: boolean) {
    this.statuses.push({ id, status, desired });
  }
  stats() {}
  log(_id: string, _l: unknown, message: string) {
    this.logs.push(message);
  }
  encoders(_e: unknown, list: string[]) {
    this.encodersSeen = list;
  }
  last(id = 'src-1') {
    return [...this.statuses].reverse().find((s) => s.id === id)!;
  }
}

const OPTS = {
  heartbeatIntervalMs: 1000,
  heartbeatTtlMs: 10_000,
  registrationTimeoutMs: 15_000,
  stallTimeoutMs: 10_000,
  stopTimeoutMs: 5000,
  whepTimeoutMs: 2000,
  initialBackoffMs: 1000,
  maxBackoffMs: 30_000,
  maxRestarts: 5,
  restartWindowMs: 120_000,
};

const CONFIG: WorkerConfig = {
  source: {
    id: 'src-1',
    name: 'Cam 1',
    type: 'SOURCE_TYPE_SRT',
    url: 'srt://10.0.0.5:9000',
    srt: { mode: 'SRT_MODE_CALLER', passphrase: 'secret-passphrase', pbkeylen: 32, streamId: 'cam1', latencyMs: 120 },
    webrtc: { bearerToken: '' },
    rtsp: { tcp: false },
    udp: { multicastInterface: '' },
  },
  output: { maxWidth: 1280, maxHeight: 720, bitrateKbps: 4000, gopMs: 2000, encoder: 'auto', maxViewers: 8 },
  iceUdpPort: 50000,
  iceAddresses: [],
};

describe('Supervisor', () => {
  let now: number;
  let launcher: FakeLauncher;
  let events: RecordingEvents;
  let sup: Supervisor;

  beforeEach(() => {
    now = 1_000_000;
    launcher = new FakeLauncher();
    events = new RecordingEvents();
    sup = new Supervisor(OPTS, launcher, events, () => now);
  });

  function connect(link = new FakeLink(), encoders: string[] = ['nvh264enc', 'x264enc']) {
    const { req, proc } = launcher.last;
    const cmds = sup.attachWorker(
      { workerId: req.workerId, token: req.token, pid: proc.pid, version: 't', engine: 'ENGINE_GSTREAMER', encoders },
      link,
    );
    for (const c of cmds ?? []) link.send(c);
    return { link, cmds, req, proc };
  }

  function workerState(state: ProtoRenderState, message = '') {
    sup.onWorkerEvent(launcher.last.req.workerId, { event: 'state', state: { state, message } });
  }

  function heartbeat(tick: number, state: ProtoRenderState = 'RENDER_STATE_STANDBY') {
    sup.onWorkerEvent(launcher.last.req.workerId, {
      event: 'heartbeat',
      heartbeat: { seq: 1, sentUnixMs: now, state, lastPipelineTickUnixMs: tick },
    });
  }

  it('launches a standby worker as soon as a source is added and configures it on connect', () => {
    sup.add('src-1', CONFIG, 'gstreamer');
    expect(launcher.launched).toHaveLength(1);
    expect(launcher.last.req.engine).toBe('gstreamer');
    expect(events.last().status.state).toBe('starting');

    const { link } = connect();
    expect(link.kinds()).toEqual(['configure']); // not playing yet
    expect((link.sent[0] as any).configure.source.srt.passphrase).toBe('secret-passphrase');
    expect(events.encodersSeen).toEqual(['nvh264enc', 'x264enc']);

    workerState('RENDER_STATE_STANDBY', 'ready');
    expect(events.last().status.state).toBe('standby');
  });

  it('rejects unknown workers, wrong tokens, wrong pids and reused tokens', () => {
    sup.add('src-1', CONFIG, 'gstreamer');
    const { req, proc } = launcher.last;
    const hello = { workerId: req.workerId, token: req.token, pid: proc.pid, version: 't', engine: 'ENGINE_GSTREAMER' as const, encoders: [] };
    expect(sup.attachWorker({ ...hello, workerId: 'nope' }, new FakeLink())).toBeNull();
    expect(sup.attachWorker({ ...hello, token: 'x'.repeat(64) }, new FakeLink())).toBeNull();
    expect(sup.attachWorker({ ...hello, pid: 1 }, new FakeLink())).toBeNull();
    expect(sup.attachWorker(hello, new FakeLink())).not.toBeNull();
    expect(sup.attachWorker(hello, new FakeLink())).toBeNull(); // single use
  });

  it('sends Play to a warm worker immediately and Stop returns it to standby', () => {
    sup.add('src-1', CONFIG, 'gstreamer');
    const { link } = connect();
    workerState('RENDER_STATE_STANDBY');
    sup.play('src-1');
    expect(link.kinds()).toEqual(['configure', 'play']);
    workerState('RENDER_STATE_PLAYING');
    expect(events.last().status.state).toBe('playing');
    expect(events.last().desired).toBe(true);
    sup.stop('src-1');
    expect(link.kinds()).toEqual(['configure', 'play', 'stop']);
    expect(launcher.launched).toHaveLength(1); // the process is kept warm
  });

  it('kills a worker after 10 s without heartbeats, relaunches it and resumes playback', () => {
    sup.add('src-1', CONFIG, 'gstreamer');
    const first = connect();
    sup.play('src-1');
    workerState('RENDER_STATE_PLAYING');

    now += 9_000;
    heartbeat(now, 'RENDER_STATE_PLAYING');
    now += 9_900;
    sup.tick();
    expect(first.proc.killed).toBe(false); // 9.9 s since the last heartbeat

    now += 200;
    sup.tick();
    expect(first.proc.killed).toBe(true);
    expect(events.logs.some((l) => l.includes('no heartbeat for 10.0 s'))).toBe(true);

    sup.tick(); // reap
    expect(events.last().status.state).toBe('restarting');
    now += 1000;
    sup.tick(); // backoff elapsed
    expect(launcher.launched).toHaveLength(2);

    const second = connect();
    expect(second.link.kinds()).toEqual(['configure', 'play']); // playback resumes
  });

  it('kills a worker that never connects', () => {
    sup.add('src-1', CONFIG, 'ffmpeg');
    now += 15_001;
    sup.tick();
    expect(launcher.last.proc.killed).toBe(true);
  });

  it('kills a worker whose pipeline loop stopped ticking while playing', () => {
    sup.add('src-1', CONFIG, 'gstreamer');
    connect();
    sup.play('src-1');
    workerState('RENDER_STATE_PLAYING');
    for (let i = 0; i < 12; i++) {
      now += 1000;
      heartbeat(5555, 'RENDER_STATE_PLAYING'); // heartbeats arrive, pipeline tick frozen
      sup.tick();
    }
    expect(launcher.last.proc.killed).toBe(true);
    expect(events.logs.some((l) => l.includes('pipeline hung'))).toBe(true);
  });

  it('does not treat an idle (standby) pipeline as hung', () => {
    sup.add('src-1', CONFIG, 'gstreamer');
    connect();
    workerState('RENDER_STATE_STANDBY');
    for (let i = 0; i < 30; i++) {
      now += 1000;
      heartbeat(0);
      sup.tick();
    }
    expect(launcher.last.proc.killed).toBe(false);
  });

  it('backs off exponentially and gives up after 5 crashes in 2 minutes', () => {
    sup.add('src-1', CONFIG, 'gstreamer');
    sup.play('src-1');
    const delays: number[] = [];
    for (let i = 0; i < 5; i++) {
      launcher.last.proc.exit(3);
      sup.tick();
      const st = events.last().status;
      expect(st.state).toBe('restarting');
      const delay = Number(/restarting in ([\d.]+) s/.exec(st.message)![1]) * 1000;
      delays.push(delay);
      now += delay;
      sup.tick();
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000]);
    launcher.last.proc.exit(3);
    sup.tick();
    expect(events.last().status.state).toBe('failed');
    expect(events.last().desired).toBe(false);

    // An explicit Play starts over.
    sup.play('src-1');
    expect(launcher.launched).toHaveLength(7);
  });

  it('marks a source failed (no restart loop) when the worker rejects its configuration', () => {
    sup.add('src-1', CONFIG, 'gstreamer');
    connect();
    workerState('RENDER_STATE_ERROR', 'invalid SRT passphrase');
    launcher.last.proc.exit(EXIT_CONFIG);
    sup.tick();
    expect(events.last().status.state).toBe('failed');
    expect(events.last().status.message).toContain('invalid SRT passphrase');
    now += 60_000;
    sup.tick();
    expect(launcher.launched).toHaveLength(1);
  });

  it('restarts a worker that was terminated externally (exit code 1, e.g. taskkill /F)', () => {
    sup.add('src-1', CONFIG, 'gstreamer');
    connect();
    workerState('RENDER_STATE_PLAYING');
    launcher.last.proc.exit(1);
    sup.tick();
    expect(events.last().status.state).toBe('restarting');
    now += 1_000;
    sup.tick();
    expect(launcher.launched).toHaveLength(2);
  });

  it('switches engine: idle workers relaunch now, playing ones after Stop', () => {
    sup.add('src-1', CONFIG, 'gstreamer');
    const a = connect();
    workerState('RENDER_STATE_STANDBY');

    const cfg2 = { ...CONFIG, source: { ...CONFIG.source, id: 'src-2' } };
    sup.add('src-2', cfg2, 'gstreamer');
    const b = connect();
    sup.play('src-2');

    sup.setEngine('ffmpeg');
    expect(a.link.kinds()).toContain('shutdown');
    expect(b.link.kinds()).not.toContain('shutdown');

    a.proc.exit(0);
    sup.tick();
    const relaunched = launcher.launched.filter((l) => l.req.sourceId === 'src-1');
    expect(relaunched).toHaveLength(2);
    expect(relaunched[1]!.req.engine).toBe('ffmpeg');

    sup.stop('src-2');
    expect(b.link.kinds()).toContain('shutdown');
    b.proc.exit(0);
    sup.tick();
    expect(launcher.last.req).toMatchObject({ sourceId: 'src-2', engine: 'ffmpeg' });
  });

  it('removing a source shuts its worker down and forgets it', () => {
    sup.add('src-1', CONFIG, 'gstreamer');
    const { link, proc } = connect();
    sup.remove('src-1');
    expect(link.kinds()).toContain('shutdown');
    proc.exit(0);
    sup.tick();
    expect(sup.has('src-1')).toBe(false);
    now += 60_000;
    sup.tick();
    expect(launcher.launched).toHaveLength(1);
  });

  it('hard-kills a worker that ignores Shutdown', () => {
    sup.add('src-1', CONFIG, 'gstreamer');
    const { proc } = connect();
    sup.remove('src-1');
    now += 5001;
    sup.tick();
    expect(proc.killed).toBe(true);
    sup.tick();
    expect(sup.has('src-1')).toBe(false);
  });

  it('relays WHEP offers and answers', async () => {
    sup.add('src-1', CONFIG, 'gstreamer');
    const { link, req } = connect();
    await expect(sup.whepOffer('src-1', 'v=0')).rejects.toMatchObject({ statusCode: 409 }); // not playing
    sup.play('src-1');
    workerState('RENDER_STATE_PLAYING');
    const pending = sup.whepOffer('src-1', 'v=0 offer');
    const offer = (link.sent.at(-1) as any).whepOffer;
    expect(offer.sdp).toBe('v=0 offer');
    sup.onWorkerEvent(req.workerId, {
      event: 'whepAnswer',
      whepAnswer: { requestId: offer.requestId, sessionId: 'sess-1', sdp: 'v=0 answer', error: '' },
    });
    await expect(pending).resolves.toEqual({ sessionId: 'sess-1', sdp: 'v=0 answer' });

    const rejected = sup.whepOffer('src-1', 'v=0 offer');
    const offer2 = (link.sent.at(-1) as any).whepOffer;
    sup.onWorkerEvent(req.workerId, {
      event: 'whepAnswer',
      whepAnswer: { requestId: offer2.requestId, sessionId: '', sdp: '', error: 'too many viewers' },
    });
    await expect(rejected).rejects.toMatchObject({ statusCode: 429 });
  });

  it('fails pending WHEP offers when the worker disconnects', async () => {
    sup.add('src-1', CONFIG, 'gstreamer');
    const { link, req } = connect();
    sup.play('src-1');
    workerState('RENDER_STATE_PLAYING');
    const pending = sup.whepOffer('src-1', 'v=0');
    sup.detachWorker(req.workerId, link);
    await expect(pending).rejects.toMatchObject({ statusCode: 503 });
  });

  it('retries with backoff when the executable cannot be started', () => {
    launcher.fail = true;
    sup.add('src-1', CONFIG, 'gstreamer');
    expect(events.last().status.state).toBe('restarting');
    launcher.fail = false;
    now += 1000;
    sup.tick();
    expect(launcher.launched).toHaveLength(1);
  });
});
