// Builds OpenPlayerManager.exe: esbuild bundles the TypeScript sources into one CommonJS file, and
// Node's single-executable support (node --build-sea) embeds it into a copy of node.exe.
//
//   node scripts/build.mjs [--out <dir>]      default: manager/dist
//
// The executable needs the proto/ folder and the web UI (web/dist) at the paths in manager.json;
// scripts/package.ps1 lays them out next to it.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: { out: { type: 'string', default: path.join(root, 'dist') } } });
const out = path.resolve(values.out);
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const [major] = process.versions.node.split('.').map(Number);
if (major < 25) throw new Error(`node ${process.versions.node}: node 25 or newer is needed for --build-sea`);

mkdirSync(out, { recursive: true });
const bundle = path.join(out, 'manager.cjs');
const exe = path.join(out, process.platform === 'win32' ? 'OpenPlayerManager.exe' : 'OpenPlayerManager');

const version = process.env.OPENPLAYER_VERSION ?? pkg.version;
const result = await build({
  entryPoints: [path.join(root, 'src/main.ts')],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: `node${major}`,
  minify: false, // readable stack traces in the service log
  sourcemap: false,
  legalComments: 'external',
  define: {
    OPENPLAYER_VERSION: JSON.stringify(version),
    // Only the source-checkout code path reads import.meta.url (see resolveAppPath); the packaged
    // executable finds its folders next to process.execPath.
    'import.meta.url': JSON.stringify('file:///'),
  },
  logLevel: 'warning',
  metafile: true,
});
const kb = Math.round(readFileSync(bundle).length / 1024);
console.log(`bundled ${path.relative(process.cwd(), bundle)} (${kb} KiB, version ${version})`);

const seaConfig = path.join(out, 'sea-config.json');
writeFileSync(
  seaConfig,
  JSON.stringify(
    {
      main: bundle,
      output: exe,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: true,
    },
    null,
    2,
  ),
);
rmSync(exe, { force: true });
execFileSync(process.execPath, ['--build-sea', seaConfig], { stdio: 'inherit' });
console.log(`built ${path.relative(process.cwd(), exe)}`);
