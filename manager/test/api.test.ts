import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SourceView } from '@openplayer/shared';
import { Client, createUser, SRT_SOURCE, startApp, waitUntil, type TestEnv } from './helpers.ts';

describe('OpenPlayerManager API', () => {
  let env: TestEnv;
  let admin: Client;

  beforeEach(async () => {
    env = await startApp();
    admin = await createUser(env, 'admin', 'admin');
  });
  afterEach(async () => {
    await env.close();
  });

  async function addSource(body: unknown = SRT_SOURCE): Promise<SourceView> {
    const res = await admin.request('POST', '/api/sources', body);
    expect(res.status, res.text).toBe(201);
    return res.body;
  }

  async function waitState(id: string, state: string, timeoutMs = 3000): Promise<SourceView> {
    return waitUntil(async () => {
      const r = await admin.request('GET', `/api/sources/${id}`);
      return r.body?.status?.state === state ? (r.body as SourceView) : null;
    }, timeoutMs, `state ${state}`);
  }

  it('requires authentication and CSRF', async () => {
    const anon = new Client(env);
    expect((await anon.request('GET', '/api/sources')).status).toBe(401);
    expect((await admin.request('POST', '/api/sources', SRT_SOURCE, { csrf: false })).status).toBe(403);
  });

  it('creates a source, persists it without exposing secrets, and starts a standby worker', async () => {
    const src = await addSource();
    expect(src.url).toBe('srt://10.0.0.5:9000');
    expect(src.srt).toEqual({ mode: 'caller', hasPassphrase: true, pbkeylen: 32, streamId: 'cam1', latencyMs: 200 });
    expect(JSON.stringify(src)).not.toContain('very-secret-pass');

    expect(env.launcher.launches).toHaveLength(1);
    const ready = await waitState(src.id, 'standby');
    expect(ready.status.engine).toBe('gstreamer');

    // The worker received the full configuration including the secret, over gRPC.
    const configure = env.launcher.current(src.id).commands.find((c) => c.command === 'configure').configure;
    expect(configure.source).toMatchObject({
      type: 'SOURCE_TYPE_SRT',
      url: 'srt://10.0.0.5:9000',
      srt: { mode: 'SRT_MODE_CALLER', passphrase: 'very-secret-pass', pbkeylen: 32, streamId: 'cam1', latencyMs: 200 },
    });
    expect(configure.iceUdpPort).toBe(50000);
    expect(configure.heartbeatIntervalMs).toBe(200);

    // The secret is encrypted at rest.
    const row = await env.service.db.kysely.selectFrom('live_sources').selectAll().executeTakeFirstOrThrow();
    expect(row.config_json).not.toContain('very-secret-pass');
    expect(row.secret_enc).toMatch(/^v1:/);
  });

  it('keeps, replaces or removes the passphrase on update', async () => {
    const src = await addSource();
    const base = { ...SRT_SOURCE, srt: { ...SRT_SOURCE.srt, passphrase: undefined } };
    let res = await admin.request('PUT', `/api/sources/${src.id}`, { ...base, name: 'Renamed' });
    expect(res.body.name).toBe('Renamed');
    expect(res.body.srt.hasPassphrase).toBe(true);
    res = await admin.request('PUT', `/api/sources/${src.id}`, { ...base, srt: { ...base.srt, passphrase: null } });
    expect(res.body.srt.hasPassphrase).toBe(false);
    // The live worker got the new configuration.
    await waitUntil(() => env.launcher.current(src.id).commands.filter((c) => c.command === 'configure').length >= 3);
  });

  it('validates source definitions', async () => {
    const bad = [
      { ...SRT_SOURCE, address: { mode: 'url', url: 'srt://1.2.3.4:9000?passphrase=x' } },
      { ...SRT_SOURCE, address: { mode: 'url', url: 'rtmp://1.2.3.4/live' } },
      { ...SRT_SOURCE, srt: { ...SRT_SOURCE.srt, passphrase: 'short' } },
      { ...SRT_SOURCE, srt: { ...SRT_SOURCE.srt, pbkeylen: 20 } },
      { ...SRT_SOURCE, address: { mode: 'hostport', host: '', port: 9000 } },
      { name: 'x', type: 'rtmp', address: { mode: 'hostport', host: 'h', port: 70000 } },
    ];
    for (const body of bad) {
      const res = await admin.request('POST', '/api/sources', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    // SRT listener without a host binds to all interfaces.
    const listener = await addSource({ ...SRT_SOURCE, address: { mode: 'hostport', host: '', port: 9001 }, srt: { mode: 'listener' } });
    expect(listener.url).toBe('srt://0.0.0.0:9001');
    const rtmp = await addSource({ name: 'R', type: 'rtmp', address: { mode: 'hostport', host: 'media.local', port: 1935, path: 'live/key' } });
    expect(rtmp.url).toBe('rtmp://media.local:1935/live/key');
  });

  it('plays and stops; every connected browser sees the change', async () => {
    const viewer = await createUser(env, 'viewer', 'viewer');
    const evA = await admin.connectEvents();
    const evB = await viewer.connectEvents();
    const src = await addSource();
    await waitState(src.id, 'standby');

    const res = await admin.request('POST', `/api/sources/${src.id}/play`);
    expect(res.status).toBe(200);
    expect(res.body.desiredState).toBe('playing');
    for (const ev of [evA, evB]) {
      await ev.waitFor((m) => m.type === 'status' && m.sourceId === src.id && m.status.state === 'playing');
      await ev.waitFor((m) => m.type === 'stats' && m.sourceId === src.id && m.stats.width === 1920);
    }
    expect(env.launcher.current(src.id).kinds()).toEqual(['configure', 'play']);

    await admin.request('POST', `/api/sources/${src.id}/stop`);
    await evB.waitFor((m) => m.type === 'status' && m.sourceId === src.id && m.status.state === 'standby' && m.desiredState === 'stopped');
    expect(env.launcher.launches).toHaveLength(1); // the same warm process
    evA.close();
    evB.close();
  });

  it('enforces roles: viewers watch, operators play, admins configure', async () => {
    const viewer = await createUser(env, 'viewer', 'viewer');
    const operator = await createUser(env, 'operator', 'operator');
    const src = await addSource();
    await waitState(src.id, 'standby');

    expect((await viewer.request('GET', '/api/sources')).status).toBe(200);
    expect((await viewer.request('POST', `/api/sources/${src.id}/play`)).status).toBe(403);
    expect((await viewer.request('POST', '/api/sources', SRT_SOURCE)).status).toBe(403);
    expect((await operator.request('POST', '/api/sources', SRT_SOURCE)).status).toBe(403);
    expect((await operator.request('PUT', '/api/settings', { engine: 'ffmpeg' })).status).toBe(403);
    expect((await operator.request('POST', `/api/sources/${src.id}/play`)).status).toBe(200);
    expect((await operator.request('POST', `/api/sources/${src.id}/stop`)).status).toBe(200);
    expect((await viewer.request('GET', '/api/admin/users')).status).toBe(403);
  });

  it('allows at most 8 sources to play at once', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 9; i++) {
      ids.push((await addSource({ ...SRT_SOURCE, name: `Cam ${i}`, address: { mode: 'hostport', host: '10.0.0.5', port: 9000 + i } })).id);
    }
    const results = await Promise.all(ids.map((id) => admin.request('POST', `/api/sources/${id}/play`)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(8);
    expect(results.filter((r) => r.status === 409)).toHaveLength(1);
    // Each source has its own WebRTC UDP port.
    const ports = ids.map((id) => env.launcher.current(id).commands.find((c) => c.command === 'configure')?.configure.iceUdpPort);
    expect(new Set(ports).size).toBe(9);
  });

  it('relays WHEP offers to the render worker and returns the answer', async () => {
    const viewer = await createUser(env, 'viewer', 'viewer');
    const src = await addSource();
    await waitState(src.id, 'standby');

    let res = await viewer.request('POST', `/api/sources/${src.id}/whep`, 'v=0\r\noffer', { contentType: 'application/sdp' });
    expect(res.status).toBe(409); // not playing

    await admin.request('POST', `/api/sources/${src.id}/play`);
    await waitState(src.id, 'playing');
    res = await viewer.request('POST', `/api/sources/${src.id}/whep`, 'v=0\r\noffer', { contentType: 'application/sdp' });
    expect(res.status).toBe(201);
    expect(res.headers.get('content-type')).toContain('application/sdp');
    expect(res.text).toBe('v=0\r\nanswer');
    const location = res.headers.get('location')!;
    expect(location).toMatch(new RegExp(`^/api/sources/${src.id}/whep/sess-\\d+$`));

    const offer = env.launcher.current(src.id).commands.find((c) => c.command === 'whepOffer');
    expect(offer.whepOffer.sdp).toBe('v=0\r\noffer');

    expect((await viewer.request('DELETE', location)).status).toBe(200);
    await waitUntil(() => env.launcher.current(src.id).kinds().includes('whepDelete'));
    expect((await viewer.request('POST', `/api/sources/${src.id}/whep`, 'not sdp', { contentType: 'application/sdp' })).status).toBe(400);
  });

  it('switches the engine: idle workers are relaunched with the new engine', async () => {
    const idle = await addSource();
    const playing = await addSource({ ...SRT_SOURCE, name: 'Cam 2' });
    await waitState(idle.id, 'standby');
    await waitState(playing.id, 'standby');
    await admin.request('POST', `/api/sources/${playing.id}/play`);
    await waitState(playing.id, 'playing');

    const res = await admin.request('PUT', '/api/settings', { engine: 'ffmpeg' });
    expect(res.status).toBe(200);
    expect(res.body.engine).toBe('ffmpeg');
    expect(res.body.info.maxPlaying).toBe(8);

    await waitUntil(() => env.launcher.forSource(idle.id).length === 2);
    expect(env.launcher.current(idle.id).req.engine).toBe('ffmpeg');
    const relaunched = await waitState(idle.id, 'standby');
    expect(relaunched.status.engine).toBe('ffmpeg');
    expect(env.launcher.forSource(playing.id)).toHaveLength(1); // keeps playing on GStreamer

    await admin.request('POST', `/api/sources/${playing.id}/stop`);
    await waitUntil(() => env.launcher.forSource(playing.id).length === 2);
    expect(env.launcher.current(playing.id).req.engine).toBe('ffmpeg');

    // Persisted.
    expect((await admin.request('GET', '/api/settings')).body.engine).toBe('ffmpeg');
  });

  it('kills a worker that stops sending heartbeats and relaunches it', async () => {
    env.launcher.heartbeats = false;
    const src = await addSource();
    const first = await waitUntil(() => env.launcher.forSource(src.id)[0]);
    // TTL is 1.5 s in tests (10 s in production).
    await waitUntil(() => env.launcher.forSource(src.id).length >= 2, 6000, 'relaunch');
    expect(first.commands.length).toBeGreaterThan(0);
    const logs = await admin.request('GET', `/api/sources/${src.id}/logs`);
    expect(logs.body.some((l: { message: string }) => l.message.includes('no heartbeat'))).toBe(true);
  });

  it('deleting a source shuts its worker down', async () => {
    const src = await addSource();
    await waitState(src.id, 'standby');
    expect((await admin.request('DELETE', `/api/sources/${src.id}`)).status).toBe(204);
    await waitUntil(() => env.launcher.current(src.id).kinds().includes('shutdown'));
    expect((await admin.request('GET', `/api/sources/${src.id}`)).status).toBe(404);
    await waitUntil(() => !env.service.supervisor.has(src.id));
  });

  it('manages users and lets users change their own password', async () => {
    let res = await admin.request('POST', '/api/admin/users', { username: 'Op1', password: 'operator-pass-1', role: 'operator' });
    expect(res.status).toBe(201);
    expect(res.body.username).toBe('op1');
    const op = await Client.login(env, 'op1', 'operator-pass-1');
    res = await op.request('POST', '/api/auth/password', { currentPassword: 'wrong', newPassword: 'operator-pass-2' });
    expect(res.status).toBe(400);
    res = await op.request('POST', '/api/auth/password', { currentPassword: 'operator-pass-1', newPassword: 'operator-pass-2' });
    expect(res.status).toBe(200);
    await Client.login(env, 'op1', 'operator-pass-2');
    res = await admin.request('PATCH', `/api/admin/users/${(await env.service.users.findByUsername('admin'))!.id}`, { role: 'viewer' });
    expect(res.status).toBe(400); // cannot demote yourself
  });
});
