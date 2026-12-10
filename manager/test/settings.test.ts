// Settings that apply after a service restart: API port and Windows Firewall rules (Settings →
// Network / Security), and the restart endpoint.
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { SettingsView, SourceView } from '@openplayer/shared';
import type { Firewall, FirewallPolicy } from '../src/firewall.ts';
import { createUser, SRT_SOURCE, startApp, waitUntil, type TestEnv } from './helpers.ts';

class FakeFirewall implements Firewall {
  readonly applied: FirewallPolicy[] = [];
  fail: string | null = null;

  async apply(policy: FirewallPolicy): Promise<void> {
    if (this.fail) throw new Error(this.fail);
    this.applied.push(policy);
  }
}

function freePort(): Promise<{ port: number; server: net.Server }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as net.AddressInfo).port, server }));
  });
}

describe('settings applied at start-up', () => {
  let env: TestEnv | null = null;
  const cleanups: (() => void)[] = [];

  afterEach(async () => {
    await env?.close();
    env = null;
    for (const c of cleanups.splice(0)) c();
  });

  it('turns the firewall rules on by default, also for public networks, and applies them at start-up', async () => {
    const firewall = new FakeFirewall();
    env = await startApp({}, { app: { firewall } });
    const admin = await createUser(env, 'admin', 'admin');
    const s: SettingsView = (await admin.request('GET', '/api/settings')).body;
    expect(s.security).toEqual({ firewall: true, firewallPublic: true });
    expect(s.network.apiPort).toBeNull();
    expect(s.info.firewall).toEqual({ managed: true, error: null });
    expect(s.info.restartPending).toEqual([]);
    expect(firewall.applied).toEqual([{ enabled: true, publicNetworks: true }]);
  });

  it('saves firewall changes for the next start and reports them as pending', async () => {
    const firewall = new FakeFirewall();
    env = await startApp({}, { app: { firewall } });
    const admin = await createUser(env, 'admin', 'admin');

    let res = await admin.request('PUT', '/api/settings', { security: { firewallPublic: false } });
    expect(res.status, res.text).toBe(200);
    expect(res.body.security).toEqual({ firewall: true, firewallPublic: false });
    expect(res.body.info.restartPending).toEqual(['firewall']);
    expect(firewall.applied).toHaveLength(1); // nothing changes until the restart

    res = await admin.request('PUT', '/api/settings', { security: { firewallPublic: true } });
    expect(res.body.info.restartPending).toEqual([]);
  });

  it('applies the policy saved before the start', async () => {
    const firewall = new FakeFirewall();
    env = await startApp(
      {},
      {
        app: { firewall },
        beforeListen: async (service) => void (await service.settings.update({ security: { firewall: false } })),
      },
    );
    expect(firewall.applied).toEqual([{ enabled: false, publicNetworks: true }]);
  });

  it('reports a firewall that could not be configured', async () => {
    const firewall = new FakeFirewall();
    firewall.fail = 'netsh add rule failed: The requested operation requires elevation.';
    env = await startApp({}, { app: { firewall } });
    const admin = await createUser(env, 'admin', 'admin');
    const s: SettingsView = (await admin.request('GET', '/api/settings')).body;
    expect(s.info.firewall.error).toContain('requires elevation');
  });

  it('does not touch the firewall or report it as pending when the manager does not manage it', async () => {
    env = await startApp({}, { app: { firewall: null } });
    const admin = await createUser(env, 'admin', 'admin');
    const res = await admin.request('PUT', '/api/settings', { security: { firewall: false } });
    expect(res.body.info.firewall.managed).toBe(false);
    expect(res.body.info.restartPending).toEqual([]);
  });

  it('saves the API port for the next start without restarting playing sources', async () => {
    env = await startApp();
    const admin = await createUser(env, 'admin', 'admin');
    const created = await admin.request('POST', '/api/sources', SRT_SOURCE);
    const id = (created.body as SourceView).id;
    await admin.request('POST', `/api/sources/${id}/play`);
    await waitUntil(async () => (await admin.request('GET', `/api/sources/${id}`)).body.status.state === 'playing', 3000, 'playing');
    const launches = env.launcher.launches.length;
    const worker = env.launcher.current(id);
    const commands = worker.commands.length;

    const res = await admin.request('PUT', '/api/settings', { network: { apiPort: 9443 } });
    expect(res.status, res.text).toBe(200);
    expect(res.body.network.apiPort).toBe(9443);
    expect(res.body.info.apiPort).toBe(9443);
    expect(res.body.info.httpsPort).toBe(env.httpPort);
    expect(res.body.info.restartPending).toEqual(['apiPort']);

    await new Promise((r) => setTimeout(r, 300));
    expect(env.launcher.launches.length).toBe(launches);
    expect(worker.commands.slice(commands).map((c) => c.command)).toEqual([]);

    const bad = await admin.request('PUT', '/api/settings', { network: { apiPort: 70000 } });
    expect(bad.status).toBe(400);
  });

  it('listens on the saved API port', async () => {
    const { port, server } = await freePort();
    await new Promise<void>((r) => server.close(() => r()));
    env = await startApp({}, { beforeListen: async (service) => void (await service.settings.update({ network: { apiPort: port } })) });
    expect(env.httpPort).toBe(port);
    const admin = await createUser(env, 'admin', 'admin');
    const s: SettingsView = (await admin.request('GET', '/api/settings')).body;
    expect(s.info.restartPending).toEqual([]);
    expect(s.info.startupWarnings).toEqual([]);
  });

  it('falls back to the port of manager.json when the saved API port is in use', async () => {
    const { port, server } = await freePort();
    cleanups.push(() => server.close());
    env = await startApp({}, { beforeListen: async (service) => void (await service.settings.update({ network: { apiPort: port } })) });
    expect(env.httpPort).not.toBe(port);
    const admin = await createUser(env, 'admin', 'admin');
    const s: SettingsView = (await admin.request('GET', '/api/settings')).body;
    expect(s.info.startupWarnings).toHaveLength(1);
    expect(s.info.startupWarnings[0]).toContain(`Port ${port} could not be used`);
  });

  it('restarts the service on request (administrators only, under OpenPlayerService only)', async () => {
    let restarts = 0;
    env = await startApp({}, { app: { restart: () => void restarts++ } });
    const admin = await createUser(env, 'admin', 'admin');
    const viewer = await createUser(env, 'viewer', 'viewer');
    expect((await admin.request('GET', '/api/settings')).body.info.restartAvailable).toBe(true);
    expect((await viewer.request('POST', '/api/settings/restart')).status).toBe(403);
    const res = await admin.request('POST', '/api/settings/restart');
    expect(res.status, res.text).toBe(202);
    await waitUntil(() => restarts === 1, 2000, 'restart');
  });

  it('refuses a restart when there is no service to start the manager again', async () => {
    env = await startApp();
    const admin = await createUser(env, 'admin', 'admin');
    expect((await admin.request('GET', '/api/settings')).body.info.restartAvailable).toBe(false);
    const res = await admin.request('POST', '/api/settings/restart');
    expect(res.status).toBe(409);
  });
});
