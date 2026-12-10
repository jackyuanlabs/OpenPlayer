// Bootstrap configuration of OpenPlayerManager (manager.json). Everything a user changes from the
// web UI (Live Sources, engine, output, ...) lives in the database instead.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const ConfigSchema = z.object({
  http: z
    .object({
      host: z.string().default('0.0.0.0'),
      port: z.number().int().min(0).max(65535).default(8443),
      // HTTPS certificate. Empty: a self-signed certificate is generated into <dataDir>/certs.
      tls: z
        .object({ cert: z.string().default(''), key: z.string().default('') })
        .default({ cert: '', key: '' }),
      // Development only: serve plain HTTP (no certificate).
      insecureHttp: z.boolean().default(false),
    })
    .default({ host: '0.0.0.0', port: 8443, tls: { cert: '', key: '' }, insecureHttp: false }),
  // false: never change Windows Firewall rules (e.g. where Group Policy manages the firewall);
  // Settings → Security then has no effect.
  windowsFirewall: z.boolean().default(true),
  // Extra browser origins allowed to call the API (the manager's own origin is always allowed).
  allowedOrigins: z.array(z.string()).default([]),
  dataDir: z.string().default('data'),
  // Base64 32-byte key for encrypting source secrets at rest; generated into <dataDir>/secret.key.
  secretKey: z.string().default(''),
  // Empty: next to OpenPlayerManager.exe (installed layout), or the source checkout in development.
  webDist: z.string().default(''),
  protoDir: z.string().default(''),
  session: z
    .object({
      ttlHours: z.number().positive().default(168),
      idleHours: z.number().positive().default(24),
    })
    .default({ ttlHours: 168, idleHours: 24 }),
  render: z
    .object({
      // OpenPlayerRender.exe. Empty: next to the manager executable (installed layout).
      path: z.string().default(''),
      logDir: z.string().default('logs'),
      logLevel: z.enum(['debug', 'info', 'warning', 'error']).default('info'),
    })
    .default({ path: '', logDir: 'logs', logLevel: 'info' }),
  watchdog: z
    .object({
      heartbeatIntervalMs: z.number().int().positive().default(1000),
      heartbeatTtlMs: z.number().int().positive().default(10_000),
      registrationTimeoutMs: z.number().int().positive().default(15_000),
      stallTimeoutMs: z.number().int().positive().default(10_000),
      stopTimeoutMs: z.number().int().positive().default(5000),
      whepTimeoutMs: z.number().int().positive().default(10_000),
    })
    .default({
      heartbeatIntervalMs: 1000,
      heartbeatTtlMs: 10_000,
      registrationTimeoutMs: 15_000,
      stallTimeoutMs: 10_000,
      stopTimeoutMs: 5000,
      whepTimeoutMs: 10_000,
    }),
  restart: z
    .object({
      initialBackoffMs: z.number().int().positive().default(1000),
      maxBackoffMs: z.number().int().positive().default(30_000),
      maxRestarts: z.number().int().min(1).default(5),
      windowMs: z.number().int().positive().default(120_000),
    })
    .default({ initialBackoffMs: 1000, maxBackoffMs: 30_000, maxRestarts: 5, windowMs: 120_000 }),
  limits: z
    .object({
      maxSources: z.number().int().min(1).max(256).default(32),
      maxPlaying: z.number().int().min(1).max(64).default(8),
    })
    .default({ maxSources: 32, maxPlaying: 8 }),
});

export type Config = z.infer<typeof ConfigSchema> & { baseDir: string };

export function loadConfig(file: string): Config {
  let raw: unknown;
  try {
    // Strip a UTF-8 BOM: Windows editors and PowerShell 5 often write one.
    // Whole-line // comments are allowed (the example file is annotated).
    const text = readFileSync(file, 'utf8')
      .replace(/^﻿/, '')
      .replace(/^\s*\/\/.*$/gm, '');
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`cannot read config ${file}: ${(e as Error).message}`);
  }
  return configFromObject(raw, path.dirname(path.resolve(file)), file);
}

export function configFromObject(raw: unknown, baseDir: string, file = '<inline>'): Config {
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`invalid config ${file}:\n${z.prettifyError(parsed.error)}`);
  const config = { ...parsed.data, baseDir };
  if (config.watchdog.heartbeatTtlMs <= config.watchdog.heartbeatIntervalMs) {
    throw new Error('watchdog.heartbeatTtlMs must be greater than watchdog.heartbeatIntervalMs');
  }
  return config;
}

/** True when running as the packaged OpenPlayerManager.exe (Node single executable). */
export function isSingleExecutable(): boolean {
  try {
    return (process as { getBuiltinModule?: (id: string) => { isSea?: () => boolean } | undefined }).getBuiltinModule?.('node:sea')?.isSea?.() === true;
  } catch {
    return false;
  }
}

/**
 * The web UI (`web`) or proto (`proto`) folder: the configured path, else the installed layout
 * (folders next to the executable), else the source checkout (`node manager/src/main.ts`).
 */
export function resolveAppPath(config: Config, value: string, kind: 'web' | 'proto'): string {
  if (value) return resolvePath(config, value);
  if (isSingleExecutable()) return path.join(path.dirname(process.execPath), kind);
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  return kind === 'web' ? path.join(repo, 'web', 'dist') : path.join(repo, 'proto');
}

/** Resolves a path from the config relative to the config file's folder. */
export function resolvePath(config: Config, p: string): string {
  return path.resolve(config.baseDir, p);
}
