import type { Generated, Selectable } from 'kysely';
import type { Role } from '@openplayer/shared';

export interface UsersTable {
  id: string;
  username: string;
  password_hash: string;
  role: Role;
  disabled: number; // 0 / 1
  created_at: number; // unix ms
  updated_at: number;
}

export interface SessionsTable {
  id_hash: string; // sha256 of the cookie value; the raw token is never stored
  user_id: string;
  csrf_token: string;
  created_at: number;
  expires_at: number;
  last_seen_at: number;
}

export interface LiveSourcesTable {
  id: string;
  name: string;
  type: string;
  config_json: string; // LiveSourceConfig without secrets
  // AES-256-GCM (security/crypto.ts SecretBox) of {"srtPassphrase"?, "whepToken"?} as JSON.
  secret_enc: string | null;
  desired_state: 'playing' | 'stopped';
  slot: number; // position in the playback grid
  created_at: number;
  updated_at: number;
}

export interface SettingsTable {
  key: string;
  value_json: string;
  updated_at: number;
}

export interface Database {
  users: UsersTable;
  sessions: SessionsTable;
  live_sources: LiveSourcesTable;
  settings: SettingsTable;
  kysely_migration: { name: string; timestamp: string };
  kysely_migration_lock: { id: string; is_locked: Generated<number> };
}

export type UserRow = Selectable<UsersTable>;
export type SessionRow = Selectable<SessionsTable>;
export type LiveSourceRow = Selectable<LiveSourcesTable>;
