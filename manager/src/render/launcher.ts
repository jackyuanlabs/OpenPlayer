// Starts OpenPlayerRender.exe processes for the supervisor.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ChildHandle, LaunchRequest, ProcessLauncher } from './supervisor.ts';

const MAX_LOG_BYTES = 10 * 1024 * 1024;

export interface RenderLauncherOptions {
  renderPath: string;
  logDir: string;
  dataDir: string;
  logLevel: string;
}

export class RenderLauncher implements ProcessLauncher {
  readonly #opts: RenderLauncherOptions;
  #managerAddress = '';

  constructor(opts: RenderLauncherOptions) {
    this.#opts = opts;
  }

  setManagerAddress(address: string): void {
    this.#managerAddress = address;
  }

  launch(req: LaunchRequest): ChildHandle {
    if (!this.#managerAddress) throw new Error('render control server not started');
    if (!existsSync(this.#opts.renderPath)) throw new Error(`${this.#opts.renderPath} not found`);

    mkdirSync(this.#opts.logDir, { recursive: true });
    const logFile = path.join(this.#opts.logDir, `${req.sourceId}.log`);
    rotate(logFile);
    const fd = openSync(logFile, 'a');
    try {
      const child = spawn(
        this.#opts.renderPath,
        [
          '--manager', this.#managerAddress,
          '--worker-id', req.workerId,
          '--engine', req.engine,
          '--parent-pid', String(process.pid),
          '--log-level', this.#opts.logLevel,
          '--data-dir', this.#opts.dataDir,
        ],
        {
          // The token travels in the environment, never on the command line (visible to every
          // local user through the process list).
          env: { ...process.env, OPENPLAYER_TOKEN: req.token },
          stdio: ['ignore', fd, fd],
          windowsHide: true,
          cwd: path.dirname(this.#opts.renderPath),
        },
      );
      if (child.pid === undefined) throw new Error('process did not start');
      const handle = {
        pid: child.pid,
        exitCode: null as number | null,
        exited: false,
        kill: () => {
          if (!handle.exited) child.kill('SIGKILL'); // TerminateProcess on Windows
        },
      };
      child.on('exit', (code, signal) => {
        handle.exited = true;
        handle.exitCode = code ?? (signal ? 137 : -1);
      });
      child.on('error', () => {
        handle.exited = true;
        handle.exitCode ??= -1;
      });
      return handle;
    } finally {
      closeSync(fd); // the child has its own handle now
    }
  }
}

function rotate(file: string): void {
  try {
    if (statSync(file).size > MAX_LOG_BYTES) renameSync(file, `${file}.1`);
  } catch {
    // missing file or in use: keep appending
  }
}
