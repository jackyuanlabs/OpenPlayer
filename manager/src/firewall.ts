// Windows Firewall rules for OpenPlayer, applied by the service when it starts (Settings → Security).
//
// The rules allow the programs rather than ports: TCP for OpenPlayerManager.exe (web interface,
// API, WebSocket) and UDP for OpenPlayerRender.exe (WebRTC video and SRT/UDP sources), so a new API
// port or WebRTC port range needs no new rule. Every rule is named "OpenPlayer"; the uninstaller
// removes them by that name.
import { execFile } from 'node:child_process';
import path from 'node:path';

export const FIREWALL_RULE_NAME = 'OpenPlayer';

export interface FirewallPolicy {
  /** Allow other computers to connect. false removes the rules. */
  enabled: boolean;
  /** Also on networks Windows marks as public (otherwise domain and private networks only). */
  publicNetworks: boolean;
}

export interface Firewall {
  apply(policy: FirewallPolicy): Promise<void>;
}

/** Runs netsh; needs administrator rights (the service runs as LocalSystem). */
export class NetshFirewall implements Firewall {
  readonly #managerExe: string;
  readonly #renderExe: string;
  readonly #netsh: string;
  readonly #name: string;

  constructor(managerExe: string, renderExe: string, ruleName = FIREWALL_RULE_NAME) {
    this.#name = ruleName;
    this.#managerExe = managerExe;
    this.#renderExe = renderExe;
    this.#netsh = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'netsh.exe');
  }

  async apply(policy: FirewallPolicy): Promise<void> {
    // Exit code 1 when there is no rule to delete: not an error.
    await this.#run(['delete', 'rule', `name="${this.#name}"`]).catch(() => undefined);
    if (!policy.enabled) return;
    const profile = policy.publicNetworks ? 'any' : 'domain,private';
    await this.#run(this.#addRule('TCP', profile, this.#managerExe, 'OpenPlayer web interface'));
    await this.#run(this.#addRule('UDP', profile, this.#renderExe, 'OpenPlayer video (WebRTC) and SRT/UDP sources'));
  }

  #addRule(protocol: 'TCP' | 'UDP', profile: string, program: string, description: string): string[] {
    return [
      'add',
      'rule',
      `name="${this.#name}"`,
      'dir=in',
      'action=allow',
      `protocol=${protocol}`,
      `profile=${profile}`,
      `program="${program}"`,
      `description="${description}"`,
    ];
  }

  #run(args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      // netsh parses its own command line: pass the quoting above through unchanged.
      execFile(
        this.#netsh,
        ['advfirewall', 'firewall', ...args],
        { windowsVerbatimArguments: true, windowsHide: true, timeout: 15_000 },
        (err, stdout) => {
          if (err) reject(new Error(`netsh ${args.slice(0, 2).join(' ')} failed: ${String(stdout).trim() || err.message}`));
          else resolve();
        },
      );
    });
  }
}
