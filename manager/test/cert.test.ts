import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { X509Certificate } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import * as protoLoader from '@grpc/proto-loader';
import { CertificateStore, generateSelfSigned, lanAddresses } from '../src/tls/cert.ts';
import { PROTO_LOADER_OPTIONS, renderProtoPath } from '../src/render/protocol.ts';
import { PROTO_DIR } from './helpers.ts';

describe('self-signed certificate', () => {
  it('covers localhost, the host name and every LAN address', async () => {
    const { cert, key } = await generateSelfSigned();
    const c = new X509Certificate(cert);
    expect(c.subjectAltName).toContain('DNS:localhost');
    expect(c.subjectAltName).toContain('IP Address:127.0.0.1');
    for (const ip of lanAddresses()) expect(c.subjectAltName).toContain(`IP Address:${ip}`);
    expect(key).toContain('BEGIN PRIVATE KEY');
  });

  it('is generated once and reused; uploaded certificates are validated', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'op-cert-'));
    try {
      const store = new CertificateStore(dir, null);
      const a = await store.load();
      const b = await store.load();
      expect(a.source).toBe('selfsigned');
      expect(b.cert).toBe(a.cert);

      const other = await generateSelfSigned();
      expect(() => store.saveCustom(other.cert, a.key)).toThrow(/does not belong/);
      expect(() => store.saveCustom('junk', a.key)).toThrow(/not a valid/);
      store.saveCustom(other.cert, other.key);
      expect((await store.load()).source).toBe('custom');
      store.removeCustom();
      expect((await store.load()).source).toBe('selfsigned');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('render.proto', () => {
  it('matches the field names the manager uses', () => {
    const def = protoLoader.loadSync(renderProtoPath(PROTO_DIR), { ...PROTO_LOADER_OPTIONS, includeDirs: [PROTO_DIR] });
    const fields = (name: string) =>
      ((def[`openplayer.v1.${name}`] as any).type.field as { name: string }[]).map((f) => f.name).sort();
    expect(fields('RenderEvent')).toEqual(['heartbeat', 'hello', 'log', 'state', 'stats', 'whepAnswer'].sort());
    expect(fields('ManagerCommand')).toEqual(['configure', 'play', 'stop', 'whepOffer', 'whepDelete', 'shutdown'].sort());
    expect(fields('Configure')).toEqual(['heartbeatIntervalMs', 'iceAddresses', 'iceUdpPort', 'output', 'source'].sort());
    expect(fields('Heartbeat')).toContain('lastPipelineTickUnixMs');
  });
});
