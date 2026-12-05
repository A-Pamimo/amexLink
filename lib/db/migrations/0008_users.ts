import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";

/**
 * 0008 users (Stage 1.1): the user becomes a first-class row and every owned row points at it.
 *
 * One owner row is always inserted (fresh UUID, role `owner`, email NULL), also on an empty
 * database, so first-run setup attaches its factors to that user. Every existing row is
 * assigned to the owner. No behaviour changes: the app still has exactly one user.
 *
 * Runs with `foreignKeys: "off"` (see MigrationStep): `plaid_items` is the parent of
 * `transactions` and `accounts` through `ON DELETE CASCADE`, and with enforcement on, the
 * `DROP TABLE` of a rebuild performs an implicit DELETE that would cascade into them. This is
 * SQLite's documented table-rebuild procedure; the runner executes `PRAGMA foreign_key_check`
 * before the commit and rolls the whole step back on any violation.
 *
 * Per table:
 *  - rebuilt (create new, copy, drop, rename) to get `user_id TEXT NOT NULL REFERENCES
 *    users(id) ON DELETE CASCADE`: plaid_items, accounts, transactions, sessions, passkeys,
 *    recovery_codes. Row counts are compared before the old table is dropped.
 *  - auth_state: rebuilt, keyed by `user_id` instead of the single row `CHECK (id = 1)`.
 *  - auth_challenges: `ALTER TABLE ADD COLUMN`, nullable on purpose. A sign-in challenge is
 *    issued before the caller is identified, so with more than one user it has no owner yet.
 *  - security_log: `ALTER TABLE ADD COLUMN`, nullable, no foreign key: audit rows outlive the
 *    user they are about and keep the (random, non-identifying) id.
 *  - settings stays global; `plaid_client_user_id` moves to the new `user_settings`.
 *
 * `user_id` is the last column of each rebuilt table. Every other column keeps its name, type,
 * constraints and order, so nothing that reads these tables changes.
 */

interface Rebuild {
  table: string;
  /** Full CREATE TABLE for `<table>_new`. */
  ddl: string;
  /** Columns copied one-to-one (everything except `user_id`). */
  columns: string[];
  /** Indexes to (re)create afterwards; DROP TABLE removes the old ones. */
  indexes: string[];
}

const REBUILDS: Rebuild[] = [
  {
    table: "plaid_items",
    ddl: `CREATE TABLE plaid_items_new (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL UNIQUE,
      institution_name TEXT,
      institution_id TEXT,
      created_at TEXT NOT NULL,
      last_synced_at TEXT,
      cursor TEXT,
      access_token_ct TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      last_error TEXT,
      liabilities_status TEXT,
      balance_source TEXT,
      last_refreshed_at TEXT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
    )`,
    columns: [
      "id", "item_id", "institution_name", "institution_id", "created_at", "last_synced_at",
      "cursor", "access_token_ct", "status", "last_error", "liabilities_status",
      "balance_source", "last_refreshed_at",
    ],
    indexes: [`CREATE INDEX plaid_items_user ON plaid_items(user_id)`],
  },
  {
    table: "accounts",
    ddl: `CREATE TABLE accounts_new (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL REFERENCES plaid_items(item_id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      provider_account_id TEXT NOT NULL,
      name TEXT,
      official_name TEXT,
      mask TEXT,
      type TEXT,
      subtype TEXT,
      iso_currency_code TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(provider, provider_account_id)
    )`,
    columns: [
      "id", "item_id", "provider", "provider_account_id", "name", "official_name", "mask",
      "type", "subtype", "iso_currency_code", "created_at", "updated_at",
    ],
    indexes: [
      `CREATE INDEX accounts_item ON accounts(item_id)`,
      `CREATE INDEX accounts_user ON accounts(user_id)`,
    ],
  },
  {
    table: "transactions",
    ddl: `CREATE TABLE transactions_new (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      item_id TEXT NOT NULL REFERENCES plaid_items(item_id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      amount REAL NOT NULL,
      iso_currency_code TEXT,
      date TEXT NOT NULL,
      plaid_category TEXT,
      plaid_category_detailed TEXT,
      merchant_name TEXT,
      logo_url TEXT,
      bucket TEXT NOT NULL,
      bucket_override INTEGER NOT NULL DEFAULT 0,
      pending INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
    )`,
    columns: [
      "id", "account_id", "item_id", "name", "amount", "iso_currency_code", "date",
      "plaid_category", "plaid_category_detailed", "merchant_name", "logo_url", "bucket",
      "bucket_override", "pending", "created_at",
    ],
    indexes: [
      `CREATE INDEX tx_date ON transactions(date)`,
      `CREATE INDEX tx_bucket ON transactions(bucket)`,
      `CREATE INDEX tx_item ON transactions(item_id)`,
      `CREATE INDEX tx_user ON transactions(user_id)`,
    ],
  },
  {
    table: "sessions",
    ddl: `CREATE TABLE sessions_new (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'cookie' CHECK (kind IN ('cookie', 'bearer')),
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
    )`,
    columns: ["id", "created_at", "last_seen_at", "expires_at", "kind"],
    indexes: [`CREATE INDEX sessions_user ON sessions(user_id)`],
  },
  {
    table: "passkeys",
    ddl: `CREATE TABLE passkeys_new (
      id TEXT PRIMARY KEY,
      public_key BLOB NOT NULL,
      counter INTEGER NOT NULL,
      transports TEXT,
      device_type TEXT,
      backed_up INTEGER,
      label TEXT,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
    )`,
    columns: [
      "id", "public_key", "counter", "transports", "device_type", "backed_up", "label",
      "created_at", "last_used_at",
    ],
    indexes: [`CREATE INDEX passkeys_user ON passkeys(user_id)`],
  },
  {
    table: "recovery_codes",
    ddl: `CREATE TABLE recovery_codes_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code_hash TEXT UNIQUE NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
    )`,
    columns: ["id", "code_hash", "used_at", "created_at"],
    indexes: [`CREATE INDEX recovery_codes_user ON recovery_codes(user_id)`],
  },
];

function count(db: Database.Database, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

function rebuild(db: Database.Database, r: Rebuild, ownerId: string): number {
  const cols = r.columns.join(", ");
  db.exec(r.ddl);
  db.prepare(
    `INSERT INTO ${r.table}_new (${cols}, user_id) SELECT ${cols}, ? FROM ${r.table}`
  ).run(ownerId);
  const before = count(db, r.table);
  const after = count(db, `${r.table}_new`);
  if (before !== after) {
    // Throwing rolls the whole step back; the old table has not been dropped yet.
    throw new Error(`0008 users: ${r.table} copied ${after} of ${before} rows`);
  }
  db.exec(`DROP TABLE ${r.table}`);
  db.exec(`ALTER TABLE ${r.table}_new RENAME TO ${r.table}`);
  for (const idx of r.indexes) db.exec(idx);
  return after;
}

export function usersUp(db: Database.Database): string {
  const ownerId = randomUUID();
  const now = new Date().toISOString();

  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE,
      role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
      created_at TEXT NOT NULL
    );
    -- At most one owner, so "the owner" is always well defined.
    CREATE UNIQUE INDEX users_single_owner ON users(role) WHERE role = 'owner';
  `);
  db.prepare(
    `INSERT INTO users (id, email, role, status, created_at) VALUES (?, NULL, 'owner', 'active', ?)`
  ).run(ownerId, now);

  let rows = 0;
  for (const r of REBUILDS) rows += rebuild(db, r, ownerId);

  // auth_state: one row per user instead of the single row id = 1.
  db.exec(`
    CREATE TABLE auth_state_new (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      totp_secret_ct TEXT,
      totp_confirmed_at TEXT,
      totp_last_step INTEGER,
      webauthn_user_id TEXT,
      updated_at TEXT NOT NULL
    )
  `);
  const moved = db
    .prepare(
      `INSERT INTO auth_state_new
         (user_id, totp_secret_ct, totp_confirmed_at, totp_last_step, webauthn_user_id, updated_at)
       SELECT ?, totp_secret_ct, totp_confirmed_at, totp_last_step, webauthn_user_id, updated_at
       FROM auth_state WHERE id = 1`
    )
    .run(ownerId).changes;
  if (moved !== count(db, "auth_state")) {
    throw new Error(`0008 users: auth_state moved ${moved} of ${count(db, "auth_state")} rows`);
  }
  db.exec(`DROP TABLE auth_state`);
  db.exec(`ALTER TABLE auth_state_new RENAME TO auth_state`);
  rows += moved;

  // Nullable by design (see the header comment).
  db.exec(
    `ALTER TABLE auth_challenges ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE`
  );
  rows += db.prepare(`UPDATE auth_challenges SET user_id = ?`).run(ownerId).changes;
  db.exec(`CREATE INDEX auth_challenges_user ON auth_challenges(user_id)`);

  // Everything logged so far happened on a single-owner install.
  db.exec(`ALTER TABLE security_log ADD COLUMN user_id TEXT`);
  rows += db.prepare(`UPDATE security_log SET user_id = ?`).run(ownerId).changes;
  db.exec(`CREATE INDEX security_log_user ON security_log(user_id)`);

  db.exec(`
    CREATE TABLE user_settings (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, key)
    )
  `);
  rows += db
    .prepare(
      `INSERT INTO user_settings (user_id, key, value, updated_at)
       SELECT ?, key, value, updated_at FROM settings WHERE key = 'plaid_client_user_id'`
    )
    .run(ownerId).changes;
  db.exec(`DELETE FROM settings WHERE key = 'plaid_client_user_id'`);

  return `${rows} rows`;
}
