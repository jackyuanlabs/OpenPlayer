// Global settings (engine, output, network, security), persisted as key/value rows in the settings table.
import type { Kysely } from 'kysely';
import { SettingsSchema, UpdateSettingsSchema, type EngineName, type Settings } from '@openplayer/shared';
import type { Database } from '../db/schema.ts';

const KEYS = ['engine', 'output', 'network', 'security'] as const;
type Key = (typeof KEYS)[number];

export interface SettingsChange {
  settings: Settings;
  engineChanged: boolean;
  outputChanged: boolean;
  /** The WebRTC ports or advertised addresses changed (playing sources must restart). */
  networkChanged: boolean;
}

export class SettingsService {
  readonly #db: Kysely<Database>;
  #settings: Settings = SettingsSchema.parse({});
  readonly #encoders = new Map<EngineName, string[]>();

  constructor(db: Kysely<Database>) {
    this.#db = db;
  }

  async load(): Promise<Settings> {
    const rows = await this.#db.selectFrom('settings').selectAll().execute();
    const raw: Record<string, unknown> = {};
    for (const r of rows) {
      if ((KEYS as readonly string[]).includes(r.key)) {
        try {
          raw[r.key] = JSON.parse(r.value_json);
        } catch {
          // ignore a corrupt row; defaults apply
        }
      }
    }
    const parsed = SettingsSchema.safeParse(raw);
    this.#settings = parsed.success ? parsed.data : SettingsSchema.parse({});
    return this.#settings;
  }

  get(): Settings {
    return this.#settings;
  }

  async update(input: unknown): Promise<SettingsChange> {
    const patch = UpdateSettingsSchema.parse(input);
    const cur = this.#settings;
    const next = SettingsSchema.parse({
      engine: patch.engine ?? cur.engine,
      output: { ...cur.output, ...patch.output },
      network: { ...cur.network, ...patch.network },
      security: { ...cur.security, ...patch.security },
    });
    const changed = (k: Key) => JSON.stringify(next[k]) !== JSON.stringify(cur[k]);
    const result: SettingsChange = {
      settings: next,
      engineChanged: changed('engine'),
      outputChanged: changed('output'),
      // network.apiPort only applies after a restart: it must not restart playing sources.
      networkChanged:
        next.network.iceUdpPortBase !== cur.network.iceUdpPortBase ||
        JSON.stringify(next.network.iceAddresses) !== JSON.stringify(cur.network.iceAddresses),
    };
    const now = Date.now();
    await this.#db.transaction().execute(async (trx) => {
      for (const key of KEYS) {
        if (!changed(key)) continue;
        await trx
          .insertInto('settings')
          .values({ key, value_json: JSON.stringify(next[key]), updated_at: now })
          .onConflict((oc) => oc.column('key').doUpdateSet({ value_json: JSON.stringify(next[key]), updated_at: now }))
          .execute();
      }
    });
    this.#settings = next;
    return result;
  }

  /** H.264 encoders the render workers found on this machine (reported in their Hello). */
  setEncoders(engine: EngineName, encoders: string[]): void {
    this.#encoders.set(engine, encoders);
  }

  encoders(engine: EngineName = this.#settings.engine): string[] {
    return this.#encoders.get(engine) ?? [];
  }
}
