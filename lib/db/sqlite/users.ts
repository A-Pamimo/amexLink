import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { UserInsert, UserRow, UsersRepo } from "../../db";

/** Returns the id of the single owner row. */
export type OwnerId = () => string;

const USER_COLUMNS = "id, email, role, status, created_at";

/**
 * Cached lookup of the single owner row (inserted by migration 0008; a partial unique index
 * allows at most one). Every repo uses it as the `user_id` of the rows it writes while the
 * app has one user.
 *
 * Stage 1.2 replaces this default with the caller's user_id.
 */
export function ownerIdResolver(db: Database.Database): OwnerId {
  const stmt = db.prepare(`SELECT id FROM users WHERE role = 'owner'`);
  let cached: string | null = null;
  return () => {
    if (cached !== null) return cached;
    const row = stmt.get() as { id: string } | undefined;
    if (!row) throw new Error("No owner user row; migration 0008 creates it");
    cached = row.id;
    return cached;
  };
}

export function usersRepo(db: Database.Database, ownerId: OwnerId): UsersRepo {
  const getOwnerStmt = db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE role = 'owner'`);
  const getByIdStmt = db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`);
  const listStmt = db.prepare(`SELECT ${USER_COLUMNS} FROM users ORDER BY created_at ASC, id ASC`);
  const insertStmt = db.prepare(`
    INSERT INTO users (id, email, role, status, created_at)
    VALUES (@id, @email, 'member', @status, @created_at)
  `);
  const getSettingStmt = db.prepare(
    `SELECT value FROM user_settings WHERE user_id = ? AND key = ?`
  );
  const setSettingStmt = db.prepare(`
    INSERT INTO user_settings (user_id, key, value, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);

  return {
    async getOwner() {
      const r = getOwnerStmt.get() as UserRow | undefined;
      if (!r) throw new Error("No owner user row; migration 0008 creates it");
      return r;
    },
    async getUserById(id) {
      return (getByIdStmt.get(id) as UserRow | undefined) ?? null;
    },
    async listUsers() {
      return listStmt.all() as UserRow[];
    },
    async createUser(user: UserInsert = {}) {
      const row: UserRow = {
        id: user.id ?? randomUUID(),
        email: user.email ?? null,
        role: "member",
        status: user.status ?? "active",
        created_at: new Date().toISOString(),
      };
      insertStmt.run({ id: row.id, email: row.email, status: row.status, created_at: row.created_at });
      return row;
    },
    async getUserSetting(key, user_id) {
      const r = getSettingStmt.get(user_id ?? ownerId(), key) as { value: string } | undefined;
      return r ? r.value : null;
    },
    async setUserSetting(key, value, user_id) {
      setSettingStmt.run(user_id ?? ownerId(), key, value, new Date().toISOString());
    },
  };
}
