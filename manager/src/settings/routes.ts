import os from 'node:os';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { SettingsView } from '@openplayer/shared';
import { requireAdmin, requireUser } from '../auth/plugin.ts';
import { badRequest } from '../errors.ts';
import type { EventHub } from '../events/hub.ts';
import type { SourceService } from '../sources/service.ts';
import { certificateInfo, lanAddresses, type CertificateStore, type TlsMaterial } from '../tls/cert.ts';
import { VERSION } from '../version.ts';
import type { SettingsService } from './service.ts';

const CertificateUploadSchema = z.object({
  cert: z.string().min(1).max(64 * 1024),
  key: z.string().min(1).max(64 * 1024),
});

export interface SettingsRouteDeps {
  settings: SettingsService;
  sources: SourceService;
  hub: EventHub;
  certs: CertificateStore | null; // null when serving plain HTTP (development)
  currentTls: () => TlsMaterial | null;
  applyTls: (material: TlsMaterial) => void;
  httpsPort: () => number;
  limits: { maxSources: number; maxPlaying: number };
}

export async function settingsRoutes(app: FastifyInstance, deps: SettingsRouteDeps): Promise<void> {
  const view = (): SettingsView => {
    const tls = deps.currentTls();
    return {
      ...deps.settings.get(),
      info: {
        version: VERSION,
        httpsPort: deps.httpsPort(),
        hostname: os.hostname(),
        addresses: lanAddresses(),
        maxPlaying: deps.limits.maxPlaying,
        maxSources: deps.limits.maxSources,
        iceUdpPortCount: deps.limits.maxSources,
        encoders: deps.settings.encoders(),
        certificate: tls ? certificateInfo(tls.cert) : null,
      },
    };
  };

  app.get('/api/settings', { preHandler: requireUser }, async () => view());

  app.put('/api/settings', { preHandler: requireAdmin }, async (req) => {
    const change = await deps.settings.update(req.body);
    if (change.outputChanged || change.networkChanged) await deps.sources.applySettings(change.settings);
    if (change.engineChanged) {
      req.log.info({ engine: change.settings.engine }, 'playback engine changed');
      deps.sources.setEngine(change.settings.engine);
    }
    deps.hub.publish({ type: 'settings_changed' });
    return view();
  });

  app.post('/api/settings/certificate', { preHandler: requireAdmin }, async (req) => {
    if (!deps.certs) throw badRequest('the manager is running without HTTPS');
    const { cert, key } = CertificateUploadSchema.parse(req.body);
    let material: TlsMaterial;
    try {
      material = deps.certs.saveCustom(cert, key);
    } catch (e) {
      throw badRequest((e as Error).message);
    }
    deps.applyTls(material);
    req.log.info('custom HTTPS certificate installed');
    return view();
  });

  app.delete('/api/settings/certificate', { preHandler: requireAdmin }, async (req) => {
    if (!deps.certs) throw badRequest('the manager is running without HTTPS');
    deps.certs.removeCustom();
    deps.applyTls(await deps.certs.load());
    req.log.info('custom HTTPS certificate removed');
    return view();
  });

  app.post('/api/settings/certificate/regenerate', { preHandler: requireAdmin }, async (req) => {
    if (!deps.certs) throw badRequest('the manager is running without HTTPS');
    const material = await deps.certs.regenerate();
    if (deps.currentTls()?.source === 'selfsigned') deps.applyTls(material);
    req.log.info('self-signed HTTPS certificate regenerated');
    return view();
  });
}
