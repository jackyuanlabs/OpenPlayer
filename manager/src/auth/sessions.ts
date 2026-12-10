import type { Kysely } from 'kysely';
import type { Database, UserRow } from '../db/schema.ts';
import { randomToken, sha256 } from '../security/crypto.ts';

export interface Session {
  idHash: string;
  csrfToken: string;
  user: UserRow;
}

const TOUCH_INTERVAL_MS = 60_000;

/**
 * Server-side sessions. The browser holds a random token in an HttpOnly cookie; the database
 * stores only its SHA-256, so a database leak does not yield usable session cookies.
 */
export class SessionStore {
  readonly #db: Kysely<Database>;
  readonly #ttlMs: number;
  readonly #idleMs: number;

  constructor(db: Kysely<Database>, ttlHours: number, idleHours: number) {
    this.#db = db;
    this.#ttlMs = ttlHours * 3_600_000;
    this.#idleMs = idleHours * 3_600_000;
  }

  get ttlMs(): number {
    return this.#ttlMs;
  }

  async create(userId: string): Promise<{ token: string; csrfToken: string }> {
    const token = randomToken();
    const csrfToken = randomToken();
    const now = Date.now();
    await this.#db
      .insertInto('sessions')
      .values({
        id_hash: sha256(token),
        user_id: userId,
        csrf_token: csrfToken,
        created_at: now,
        expires_at: now + this.#ttlMs,
        last_seen_at: now,
      })
      .execute();
    return { token, csrfToken };
  }

  /** Returns the session for a cookie value, or null if unknown, expired, idle or disabled. */
  async resolve(token: string | undefined): Promise<Session | null> {
    if (!token || token.length > 200) return null;
    const idHash = sha256(token);
    const row = await this.#db
      .selectFrom('sessions')
      .innerJoin('users', 'users.id', 'sessions.user_id')
      .selectAll('users')
      .select(['sessions.csrf_token', 'sessions.expires_at', 'sessions.last_seen_at'])
      .where('sessions.id_hash', '=', idHash)
      .executeTakeFirst();
    if (!row) return null;

    const now = Date.now();
    if (row.expires_at < now || row.last_seen_at + this.#idleMs < now || row.disabled === 1) {
      await this.destroy(token);
      return null;
    }
    if (now - row.last_seen_at > TOUCH_INTERVAL_MS) {
      await this.#db.updateTable('sessions').set({ last_seen_at: now }).where('id_hash', '=', idHash).execute();
    }
    const { csrf_token, expires_at, last_seen_at, ...user } = row;
    return { idHash, csrfToken: csrf_token, user };
  }

  async destroy(token: string): Promise<void> {
    await this.#db.deleteFrom('sessions').where('id_hash', '=', sha256(token)).execute();
  }

  async destroyAllForUser(userId: string): Promise<void> {
    await this.#db.deleteFrom('sessions').where('user_id', '=', userId).execute();
  }

  async purgeExpired(): Promise<void> {
    const now = Date.now();
    await this.#db
      .deleteFrom('sessions')
      .where((eb) => eb.or([eb('expires_at', '<', now), eb('last_seen_at', '<', now - this.#idleMs)]))
      .execute();
  }
}
