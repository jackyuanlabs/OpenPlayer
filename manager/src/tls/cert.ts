// HTTPS certificate management.
//
// Order of preference:
//   1. manager.json http.tls.cert/key (set by an administrator who manages files directly)
//   2. <dataDir>/certs/custom.crt + custom.key (uploaded from the Settings page)
//   3. <dataDir>/certs/selfsigned.crt + selfsigned.key, generated on first start and regenerated
//      when it nears expiry or no longer covers this machine's host name / LAN addresses.
import { createPrivateKey, randomBytes, webcrypto, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as x509 from '@peculiar/x509';

x509.cryptoProvider.set(webcrypto as unknown as Parameters<typeof x509.cryptoProvider.set>[0]);

export interface TlsMaterial {
  cert: string; // PEM
  key: string; // PEM
  source: 'config' | 'custom' | 'selfsigned';
}

export interface CertificateInfo {
  subject: string;
  notAfter: string;
  selfSigned: boolean;
}

const RENEW_BEFORE_MS = 30 * 24 * 3_600_000;
const VALIDITY_DAYS = 825; // also accepted by Apple platforms for user-trusted certificates

/** Non-internal IPv4 addresses of this machine (what LAN browsers will type in). */
export function lanAddresses(): string[] {
  const out = new Set<string>();
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) out.add(a.address);
    }
  }
  return [...out].sort();
}

function wantedNames(): { dns: string[]; ips: string[] } {
  const host = os.hostname().toLowerCase();
  return { dns: [...new Set([host, 'localhost'])], ips: ['127.0.0.1', ...lanAddresses()] };
}

export function certificateInfo(pem: string): CertificateInfo {
  const c = new X509Certificate(pem);
  return { subject: c.subject.replace(/\n/g, ', '), notAfter: new Date(c.validTo).toISOString(), selfSigned: c.subject === c.issuer };
}

function coversThisMachine(pem: string): boolean {
  const c = new X509Certificate(pem);
  if (new Date(c.validTo).getTime() - Date.now() < RENEW_BEFORE_MS) return false;
  const san = c.subjectAltName ?? '';
  const { dns, ips } = wantedNames();
  return dns.every((d) => san.includes(`DNS:${d}`)) && ips.every((ip) => san.includes(`IP Address:${ip}`));
}

export async function generateSelfSigned(): Promise<{ cert: string; key: string }> {
  const alg = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
  const keys = (await webcrypto.subtle.generateKey(alg, true, ['sign', 'verify'])) as webcrypto.CryptoKeyPair;
  const { dns, ips } = wantedNames();
  const notBefore = new Date(Date.now() - 3_600_000);
  const notAfter = new Date(Date.now() + VALIDITY_DAYS * 24 * 3_600_000);
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: `01${randomBytes(15).toString('hex')}`,
    name: `CN=OpenPlayer ${os.hostname()}, O=OpenPlayer`,
    notBefore,
    notAfter,
    signingAlgorithm: alg,
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
      new x509.SubjectAlternativeNameExtension([
        ...dns.map((value) => ({ type: 'dns' as const, value })),
        ...ips.map((value) => ({ type: 'ip' as const, value })),
      ]),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    ],
  });
  const pkcs8 = await webcrypto.subtle.exportKey('pkcs8', keys.privateKey);
  const key = x509.PemConverter.encode(pkcs8, 'PRIVATE KEY');
  return { cert: cert.toString('pem'), key };
}

export class CertificateStore {
  readonly #dir: string;
  readonly #configured: { cert: string; key: string } | null;

  constructor(dataDir: string, configured: { cert: string; key: string } | null) {
    this.#dir = path.join(dataDir, 'certs');
    this.#configured = configured;
  }

  /** Returns the certificate to serve, generating a self-signed one when needed. */
  async load(log: (msg: string) => void = () => undefined): Promise<TlsMaterial> {
    if (this.#configured) {
      return { cert: readFileSync(this.#configured.cert, 'utf8'), key: readFileSync(this.#configured.key, 'utf8'), source: 'config' };
    }
    const custom = this.#paths('custom');
    if (existsSync(custom.cert) && existsSync(custom.key)) {
      return { cert: readFileSync(custom.cert, 'utf8'), key: readFileSync(custom.key, 'utf8'), source: 'custom' };
    }
    const self = this.#paths('selfsigned');
    if (existsSync(self.cert) && existsSync(self.key)) {
      const cert = readFileSync(self.cert, 'utf8');
      if (coversThisMachine(cert)) return { cert, key: readFileSync(self.key, 'utf8'), source: 'selfsigned' };
      log('self-signed certificate expires soon or does not cover this machine\'s current addresses; regenerating');
    }
    return this.regenerate();
  }

  async regenerate(): Promise<TlsMaterial> {
    const { cert, key } = await generateSelfSigned();
    this.#write('selfsigned', cert, key);
    return { cert, key, source: 'selfsigned' };
  }

  /** Validates and stores an uploaded certificate chain + private key (PEM). */
  saveCustom(cert: string, key: string): TlsMaterial {
    let leaf: X509Certificate;
    try {
      leaf = new X509Certificate(cert);
    } catch {
      throw new Error('the certificate is not a valid PEM X.509 certificate');
    }
    let privateKey;
    try {
      privateKey = createPrivateKey(key);
    } catch {
      throw new Error('the private key is not a valid, unencrypted PEM key');
    }
    if (!leaf.checkPrivateKey(privateKey)) throw new Error('the private key does not belong to the certificate');
    if (new Date(leaf.validTo).getTime() < Date.now()) throw new Error('the certificate has expired');
    this.#write('custom', cert, key);
    return { cert, key, source: 'custom' };
  }

  /** Removes an uploaded certificate (falls back to the self-signed one). */
  removeCustom(): void {
    const p = this.#paths('custom');
    rmSync(p.cert, { force: true });
    rmSync(p.key, { force: true });
  }

  #paths(name: string) {
    return { cert: path.join(this.#dir, `${name}.crt`), key: path.join(this.#dir, `${name}.key`) };
  }

  #write(name: string, cert: string, key: string): void {
    mkdirSync(this.#dir, { recursive: true });
    const p = this.#paths(name);
    writeFileSync(p.key, key, { mode: 0o600 });
    writeFileSync(p.cert, cert);
  }
}
