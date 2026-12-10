import type { Kysely } from 'kysely';
import type { Role, UserView } from '@openplayer/shared';
import type { Database, UserRow } from '../db/schema.ts';
import { conflict, notFound } from '../errors.ts';
import { hashPassword, newId } from '../security/crypto.ts';

export function toUserView(u: UserRow): UserView {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    disabled: u.disabled === 1,
    createdAt: new Date(u.created_at).toISOString(),
  };
}

export class UserRepository {
  readonly #db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.#db = db;
  }

  findById(id: string): Promise<UserRow | undefined> {
    return this.#db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirst();
  }

  findByUsername(username: string): Promise<UserRow | undefined> {
    return this.#db
      .selectFrom('users')
      .selectAll()
      .where('username', '=', username.trim().toLowerCase())
      .executeTakeFirst();
  }

  list(): Promise<UserRow[]> {
    return this.#db.selectFrom('users').selectAll().orderBy('username').execute();
  }

  async count(): Promise<number> {
    const r = await this.#db.selectFrom('users').select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirst();
    return Number(r?.n ?? 0);
  }

  async countActiveAdmins(): Promise<number> {
    const r = await this.#db
      .selectFrom('users')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('role', '=', 'admin')
      .where('disabled', '=', 0)
      .executeTakeFirst();
    return Number(r?.n ?? 0);
  }

  async create(input: { username: string; password: string; role: Role }): Promise<UserRow> {
    if (await this.findByUsername(input.username)) throw conflict('username already exists');
    const now = Date.now();
    const row: UserRow = {
      id: newId(),
      username: input.username.trim().toLowerCase(),
      password_hash: await hashPassword(input.password),
      role: input.role,
      disabled: 0,
      created_at: now,
      updated_at: now,
    };
    await this.#db.insertInto('users').values(row).execute();
    return row;
  }

  async update(id: string, changes: { password?: string; role?: Role; disabled?: boolean }): Promise<UserRow> {
    const values: Partial<UserRow> = { updated_at: Date.now() };
    if (changes.password !== undefined) values.password_hash = await hashPassword(changes.password);
    if (changes.role !== undefined) values.role = changes.role;
    if (changes.disabled !== undefined) values.disabled = changes.disabled ? 1 : 0;
    const r = await this.#db.updateTable('users').set(values).where('id', '=', id).executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw notFound('user not found');
    return (await this.findById(id))!;
  }

  async remove(id: string): Promise<void> {
    const r = await this.#db.deleteFrom('users').where('id', '=', id).executeTakeFirst();
    if (Number(r.numDeletedRows) === 0) throw notFound('user not found');
  }
}
