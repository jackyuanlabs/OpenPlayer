// OpenPlayerManager entry point.
//
//   OpenPlayerManager.exe [--config <manager.json>] [--stop-on-stdin-close] [--restartable]
//                                                                  run the service (the Windows
//                                                                  service host closes stdin to stop,
//                                                                  and starts it again when it exits
//                                                                  with EXIT_RESTART)
//   OpenPlayerManager.exe create-admin --username <name> [--role admin|operator|viewer]
//                         [--password-stdin | --password-file <f>] [--config <file>]
//                                                                  create a user (installer)
//   OpenPlayerManager.exe regen-cert [--config <file>]              new self-signed certificate
//
// Config file: --config, else env OPENPLAYER_CONFIG, else %ProgramData%\OpenPlayer\manager.json
// for the installed executable, else manager/config/manager.json in a source checkout.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { CreateUserSchema } from '@openplayer/shared';
import { buildApp } from './app.ts';
import { isSingleExecutable, loadConfig, resolvePath, type Config } from './config.ts';
import { openDatabase } from './db/index.ts';
import { randomToken } from './security/crypto.ts';
import { CertificateStore, lanAddresses } from './tls/cert.ts';
import { UserRepository } from './users/repository.ts';
import { VERSION } from './version.ts';

/** Exit code that asks OpenPlayerService to start the manager again at once (Settings → Restart). */
const EXIT_RESTART = 75;

function defaultConfigFile(): string {
  if (process.env.OPENPLAYER_CONFIG) return process.env.OPENPLAYER_CONFIG;
  if (isSingleExecutable()) {
    return path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'OpenPlayer', 'manager.json');
  }
  // node manager/src/main.ts
  return path.resolve(path.dirname(process.argv[1] ?? '.'), '../config/manager.json');
}

const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith('-') ? argv.shift()! : 'run';
const { values } = parseArgs({
  args: argv,
  options: {
    config: { type: 'string' },
    username: { type: 'string' },
    role: { type: 'string', default: 'admin' },
    'password-stdin': { type: 'boolean', default: false },
    'password-file': { type: 'string' },
    'stop-on-stdin-close': { type: 'boolean', default: false },
    restartable: { type: 'boolean', default: false },
    version: { type: 'boolean', default: false },
  },
});

if (values.version) {
  console.log(VERSION);
  process.exit(0);
}

function config(): Config {
  const file = values.config ?? defaultConfigFile();
  if (!existsSync(file)) {
    console.error(`config file not found: ${file}`);
    console.error('Copy manager/config/manager.example.json to manager/config/manager.json (development),');
    console.error('or pass --config <file>.');
    process.exit(1);
  }
  try {
    return loadConfig(file);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

async function createAdmin(): Promise<void> {
  const cfg = config();
  let password: string;
  let generated: string | null = null;
  if (values['password-file']) {
    // Written by the installer into its private temp folder; removed as soon as it is read.
    password = readFileSync(values['password-file'], 'utf8').replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
    rmSync(values['password-file'], { force: true });
  } else if (values['password-stdin']) {
    password = await readStdin();
  } else {
    password = generated = randomToken(12);
  }
  const input = CreateUserSchema.parse({ username: values.username, password, role: values.role });
  const db = await openDatabase(path.join(resolvePath(cfg, cfg.dataDir), 'openplayer.db'));
  try {
    const users = new UserRepository(db.kysely);
    const existing = await users.findByUsername(input.username);
    if (existing) {
      // Re-running the installer: reset the password instead of failing.
      await users.update(existing.id, { password: input.password, role: input.role, disabled: false });
      console.log(`Updated ${input.role} "${input.username}"`);
    } else {
      await users.create(input);
      console.log(`Created ${input.role} "${input.username}"`);
    }
    if (generated) console.log(`Generated password: ${generated}`);
  } finally {
    await db.close();
  }
}

async function regenCert(): Promise<void> {
  const cfg = config();
  await new CertificateStore(resolvePath(cfg, cfg.dataDir), null).regenerate();
  console.log('Generated a new self-signed certificate; restart the OpenPlayer service to use it.');
}

async function run(): Promise<void> {
  const cfg = config();
  let stop: (signal: string, code?: number) => Promise<void> = async () => undefined;
  const service = await buildApp(cfg, values.restartable ? { restart: () => void stop('restart requested', EXIT_RESTART) } : {});
  const { httpPort, renderPort } = await service.listen();
  const scheme = cfg.http.insecureHttp ? 'http' : 'https';
  const urls = ['localhost', ...lanAddresses()].map((h) => `${scheme}://${h}:${httpPort}`);
  service.app.log.info({ version: VERSION, httpPort, renderPort, urls }, 'OpenPlayerManager started');
  if ((await service.users.count()) === 0) {
    service.app.log.warn('no users yet: create an administrator with `OpenPlayerManager create-admin --username admin`');
  }

  let closing = false;
  stop = async (signal: string, code = 0) => {
    if (closing) return;
    closing = true;
    service.app.log.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(code || 1), 15_000);
    force.unref();
    await service.close();
    process.exit(code);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) process.on(signal, () => void stop(signal));
  if (values['stop-on-stdin-close']) {
    // OpenPlayerService closes our stdin to ask for a graceful stop (Windows services cannot send
    // signals to a console-less child).
    process.stdin.on('end', () => void stop('stdin closed'));
    process.stdin.on('error', () => void stop('stdin closed'));
    process.stdin.resume();
  }
}

// No top-level await: the release build is a CommonJS bundle inside a single executable.
async function main(): Promise<void> {
  if (command === 'run') await run();
  else if (command === 'create-admin') await createAdmin();
  else if (command === 'regen-cert') await regenCert();
  else {
    console.error(`unknown command "${command}" (expected: create-admin, regen-cert)`);
    process.exit(2);
  }
}

main().catch((e: unknown) => {
  console.error((e as Error).message);
  process.exit(1);
});
