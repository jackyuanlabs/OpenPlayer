import type { Kysely } from 'kysely';
import type { Database, LiveSourceRow } from '../db/schema.ts';
import { notFound } from '../errors.ts';

export class SourceRepository {
  readonly #db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.#db = db;
  }

  list(): Promise<LiveSourceRow[]> {
    return this.#db.selectFrom('live_sources').selectAll().orderBy('slot').execute();
  }

  async get(id: string): Promise<LiveSourceRow> {
    const row = await this.#db.selectFrom('live_sources').selectAll().where('id', '=', id).executeTakeFirst();
    if (!row) throw notFound('source not found');
    return row;
  }

  async count(): Promise<number> {
    const r = await this.#db
      .selectFrom('live_sources')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .executeTakeFirst();
    return Number(r?.n ?? 0);
  }

  /** The lowest unused slot; slots also pick each worker's WebRTC UDP port. */
  async freeSlot(): Promise<number> {
    const used = new Set((await this.#db.selectFrom('live_sources').select('slot').execute()).map((r) => r.slot));
    let slot = 0;
    while (used.has(slot)) slot++;
    return slot;
  }

  async insert(row: LiveSourceRow): Promise<void> {
    await this.#db.insertInto('live_sources').values(row).execute();
  }

  async update(id: string, values: Partial<Omit<LiveSourceRow, 'id' | 'created_at'>>): Promise<void> {
    const r = await this.#db
      .updateTable('live_sources')
      .set({ ...values, updated_at: Date.now() })
      .where('id', '=', id)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw notFound('source not found');
  }

  async setDesired(id: string, desired: 'playing' | 'stopped'): Promise<void> {
    await this.#db.updateTable('live_sources').set({ desired_state: desired }).where('id', '=', id).execute();
  }

  async remove(id: string): Promise<void> {
    const r = await this.#db.deleteFrom('live_sources').where('id', '=', id).executeTakeFirst();
    if (Number(r.numDeletedRows) === 0) throw notFound('source not found');
  }
}
