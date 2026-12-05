import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeApp, loadApp } from "../helpers/app";
import { REQUIRED_ENV, makeReq } from "../helpers/auth";
import { makeCard } from "../helpers/cards";

let fixtureDir: string | null = null;

afterEach(() => {
  closeApp();
  if (fixtureDir) {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
    fixtureDir = null;
  }
});

const TOTP_SECRET_B32 = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const WEBAUTHN_HANDLE = "d2ViYXV0aG4tdXNlci1oYW5kbGU";
const CLIENT_USER_ID = "3d0f0a3e-1111-4222-8333-444455556666";
const PASSKEY_KEY = Buffer.from("passkey-public-key-bytes");

/** Tables that carry `user_id` after 0008, with the row count the fixture puts in each. */
const OWNED: Record<string, number> = {
  plaid_items: 2,
  accounts: 2,
  transactions: 5,
  sessions: 2,
  passkeys: 1,
  recovery_codes: 3,
  auth_challenges: 1,
  auth_state: 1,
  security_log: 3,
  user_settings: 1,
};

interface Fixture {
  dbPath: string;
  cookieToken: string;
  bearerToken: string;
  recoveryHashes: string[];
}

/**
 * A database at schema version 7, built by the real migration runner with the 0008 code step
 * left out, then filled with rows in every table the way version 7 code wrote them.
 * `opts.orphanTransaction` adds a transaction whose item does not exist (a pre-existing
 * foreign key violation, only possible by writing with enforcement off).
 */
async function buildV7Fixture(opts: { orphanTransaction?: boolean } = {}): Promise<Fixture> {
  const { migrate } = await import("@/lib/db/sqlite");
  const migrations = await import("@/lib/db/migrations");
  const { encrypt, randomToken, sha256Hex } = await import("@/lib/crypto");
  const { TOTP_AAD } = await import("@/lib/auth/totp");

  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "amexlens-v7-"));
  const dbPath = path.join(fixtureDir, "v7.sqlite");
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  const realSteps = migrations.steps.splice(0, migrations.steps.length);
  migrations.steps.push(...realSteps.filter((s) => s.id < migrations.USERS_MIGRATION_ID));
  try {
    migrate(db);
  } finally {
    migrations.steps.splice(0, migrations.steps.length, ...realSteps);
  }
  const ids = (db.prepare("SELECT id FROM _migrations ORDER BY id").all() as Array<{ id: number }>).map((r) => r.id);
  expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7]);

  const now = Date.now();
  const iso = new Date(now).toISOString();
  const later = new Date(now + 3600_000).toISOString();

  const item = db.prepare(`
    INSERT INTO plaid_items (id, item_id, institution_name, institution_id, created_at, last_synced_at,
                             cursor, access_token_ct, status, last_error, liabilities_status,
                             balance_source, last_refreshed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  item.run("row-a", "item-a", "Amex Canada", "ins_100533", iso, iso, "cursor-a",
    encrypt("access-sandbox-aaa", "plaid_items:item-a"), "active", null, "ok", "cached", iso);
  item.run("row-b", "item-b", "RBC", "ins_2", iso, null, null,
    encrypt("access-sandbox-bbb", "plaid_items:item-b"), "needs_relink", "ITEM_LOGIN_REQUIRED", null, null, null);

  const account = db.prepare(`
    INSERT INTO accounts (id, item_id, provider, provider_account_id, name, official_name, mask, type,
                          subtype, iso_currency_code, created_at, updated_at)
    VALUES (?, ?, 'plaid', ?, ?, NULL, ?, 'credit', 'credit card', 'CAD', ?, ?)
  `);
  account.run("acc-a", "item-a", "pa-a", "Cobalt", "1005", iso, iso);
  account.run("acc-b", "item-b", "pa-b", "Avion", "2222", iso, iso);

  const field = db.prepare(`
    INSERT INTO account_fields (account_id, field, provider, status, value_json, observed_at, error_code)
    VALUES (?, ?, 'plaid', ?, ?, ?, NULL)
  `);
  field.run("acc-a", "current_balance", "present", "100", iso);
  field.run("acc-a", "credit_limit", "present", "1000", iso);
  field.run("acc-b", "current_balance", "not_supplied", null, iso);

  const tx = db.prepare(`
    INSERT INTO transactions (id, account_id, item_id, name, amount, iso_currency_code, date,
                              plaid_category, plaid_category_detailed, merchant_name, logo_url,
                              bucket, bucket_override, pending, created_at)
    VALUES (?, ?, ?, ?, ?, 'CAD', ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?)
  `);
  tx.run("tx-1", "pa-a", "item-a", "STARBUCKS", 5.25, "2026-10-01", "food", 0, 0, iso);
  tx.run("tx-2", "pa-a", "item-a", "UBER", 18.4, "2026-10-02", "transport", 1, 0, iso);
  tx.run("tx-3", "pa-a", "item-a", "LOBLAWS", 92.13, "2026-10-03", "groceries", 0, 1, iso);
  tx.run("tx-4", "pa-b", "item-b", "NETFLIX", 20.99, "2026-10-04", "subscriptions", 0, 0, iso);
  tx.run("tx-5", "pa-b", "item-b", "PAYMENT", -200, "2026-10-05", "payments", 0, 0, iso);

  const cookieToken = randomToken(32);
  const bearerToken = randomToken(32);
  const session = db.prepare(
    `INSERT INTO sessions (id, created_at, last_seen_at, expires_at, kind) VALUES (?, ?, ?, ?, ?)`
  );
  session.run(sha256Hex(cookieToken), iso, iso, later, "cookie");
  session.run(sha256Hex(bearerToken), iso, iso, later, "bearer");

  db.prepare(
    `INSERT INTO auth_state (id, totp_secret_ct, totp_confirmed_at, totp_last_step, webauthn_user_id, updated_at)
     VALUES (1, ?, ?, 58000000, ?, ?)`
  ).run(encrypt(TOTP_SECRET_B32, TOTP_AAD), iso, WEBAUTHN_HANDLE, iso);

  db.prepare(
    `INSERT INTO passkeys (id, public_key, counter, transports, device_type, backed_up, label, created_at, last_used_at)
     VALUES ('cred-1', ?, 7, '["internal"]', 'multiDevice', 1, 'Laptop', ?, ?)`
  ).run(PASSKEY_KEY, iso, iso);

  const recoveryHashes = ["code-one", "code-two", "code-three"].map((c) => sha256Hex(c));
  const code = db.prepare(`INSERT INTO recovery_codes (code_hash, used_at, created_at) VALUES (?, ?, ?)`);
  code.run(recoveryHashes[0], null, iso);
  code.run(recoveryHashes[1], iso, iso);
  code.run(recoveryHashes[2], null, iso);

  db.prepare(
    `INSERT INTO auth_challenges (id, kind, challenge, expires_at, consumed_at) VALUES ('ch-1', 'auth', 'challenge-value', ?, NULL)`
  ).run(later);

  const logRow = db.prepare(
    `INSERT INTO security_log (at, event, item_id, outcome, detail) VALUES (?, ?, ?, ?, ?)`
  );
  logRow.run(iso, "token_migration", null, "ok", "0 rows");
  logRow.run(iso, "login", null, "ok", "totp");
  logRow.run(iso, "item_linked", "item-a", "ok", null);

  const setting = db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)`);
  setting.run("plaid_client_user_id", CLIENT_USER_ID, iso);
  setting.run("some_global", "kept", iso);

  if (opts.orphanTransaction) {
    db.pragma("foreign_keys = OFF");
    tx.run("tx-orphan", "pa-x", "item-gone", "ORPHAN", 1, "2026-10-06", "other", 0, 0, iso);
    db.pragma("foreign_keys = ON");
  }

  db.close();
  return { dbPath, cookieToken, bearerToken, recoveryHashes };
}

function open(dbPath: string, readonly = true) {
  return new Database(dbPath, { readonly });
}

const count = (raw: Database.Database, table: string, where = "") =>
  (raw.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`).get() as { n: number }).n;

describe("migration 0008 users (existing version 7 database)", () => {
  it("creates one owner, assigns every row to it and loses nothing", async () => {
    const fx = await buildV7Fixture();
    const { db } = await loadApp({ DB_PATH: fx.dbPath });

    const owner = await db.getOwner();
    expect(owner).toMatchObject({ email: null, role: "owner", status: "active" });
    expect(owner.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await db.listUsers()).toEqual([owner]);

    const raw = open(fx.dbPath);
    try {
      const ids = (raw.prepare("SELECT id FROM _migrations ORDER BY id").all() as Array<{ id: number }>).map((r) => r.id);
      expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

      for (const [table, n] of Object.entries(OWNED)) {
        expect(count(raw, table), `${table} row count`).toBe(n);
        expect(count(raw, table, "WHERE user_id IS ?".replace("?", `'${owner.id}'`)), `${table} owner rows`).toBe(n);
      }
      expect(count(raw, "account_fields")).toBe(3);
      expect(raw.prepare("SELECT key, value FROM settings").all()).toEqual([{ key: "some_global", value: "kept" }]);

      expect(raw.pragma("foreign_key_check")).toEqual([]);
      expect(raw.pragma("integrity_check", { simple: true })).toBe("ok");
      // No leftovers from the rebuilds.
      const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
      expect(tables.filter((t) => t.endsWith("_new"))).toEqual([]);
      // AUTOINCREMENT bookkeeping followed the rename.
      expect(raw.prepare("SELECT name, seq FROM sqlite_sequence WHERE name LIKE 'recovery_codes%'").all()).toEqual([
        { name: "recovery_codes", seq: 3 },
      ]);
      expect(raw.prepare("SELECT id FROM security_log ORDER BY id").all()).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    } finally {
      raw.close();
    }
  });

  it("leaves the schema with NOT NULL owners, cascades, the old constraints and every index", async () => {
    const fx = await buildV7Fixture();
    await loadApp({ DB_PATH: fx.dbPath });
    const raw = open(fx.dbPath);
    try {
      const col = (t: string) =>
        (raw.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string; notnull: number; pk: number }>).find(
          (c) => c.name === "user_id"
        );
      const fks = (t: string) =>
        (raw.prepare(`PRAGMA foreign_key_list(${t})`).all() as Array<{ table: string; from: string; to: string; on_delete: string }>).map(
          (f) => `${f.from}->${f.table}.${f.to}:${f.on_delete}`
        );
      const USER_FK = "user_id->users.id:CASCADE";

      for (const t of ["plaid_items", "accounts", "transactions", "sessions", "passkeys", "recovery_codes"]) {
        expect(col(t)?.notnull, `${t}.user_id NOT NULL`).toBe(1);
        expect(fks(t), t).toContain(USER_FK);
      }
      expect(col("auth_state")?.pk).toBe(1);
      expect(fks("auth_state")).toEqual([USER_FK]);
      expect(fks("user_settings")).toEqual([USER_FK]);
      // Nullable by design: a sign-in challenge precedes identification; audit rows outlive users.
      expect(col("auth_challenges")?.notnull).toBe(0);
      expect(fks("auth_challenges")).toEqual([USER_FK]);
      expect(col("security_log")?.notnull).toBe(0);
      expect(fks("security_log")).toEqual([]);

      // The pre-existing chains survived the rebuilds.
      const ITEM_FK = "item_id->plaid_items.item_id:CASCADE";
      expect(fks("transactions")).toContain(ITEM_FK);
      expect(fks("accounts")).toContain(ITEM_FK);
      expect(fks("account_fields")).toEqual(["account_id->accounts.id:CASCADE"]);

      const indexes = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((r) => r.name);
      for (const idx of [
        "tx_date", "tx_bucket", "tx_item", "accounts_item", // old ones, recreated
        "plaid_items_user", "accounts_user", "tx_user", "sessions_user", "passkeys_user",
        "recovery_codes_user", "auth_challenges_user", "security_log_user", "users_single_owner",
      ]) {
        expect(indexes, idx).toContain(idx);
      }

      const sql = (t: string) =>
        (raw.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(t) as { sql: string }).sql;
      expect(sql("sessions")).toContain("CHECK (kind IN ('cookie', 'bearer'))");
      expect(sql("accounts")).toContain("UNIQUE(provider, provider_account_id)");
      expect(sql("plaid_items")).toMatch(/item_id TEXT NOT NULL UNIQUE/);
      expect(sql("recovery_codes")).toMatch(/code_hash TEXT UNIQUE NOT NULL/);
      expect(sql("auth_state")).not.toContain("CHECK");
    } finally {
      raw.close();
    }
  });

  it("keeps every secret and factor usable: tokens, TOTP (same AAD), sessions, passkey, codes, challenge", async () => {
    const fx = await buildV7Fixture();
    const { db } = await loadApp({ ...REQUIRED_ENV, DB_PATH: fx.dbPath });
    const { decrypt, sha256Hex } = await import("@/lib/crypto");
    const { TOTP_AAD } = await import("@/lib/auth/totp");
    const owner = await db.getOwner();

    expect(TOTP_AAD).toBe("auth_state:totp");
    const state = await db.getAuthState();
    expect(decrypt(state!.totp_secret_ct!, TOTP_AAD)).toBe(TOTP_SECRET_B32);
    expect(state).toMatchObject({ totp_last_step: 58000000, webauthn_user_id: WEBAUTHN_HANDLE });
    expect(state!.totp_confirmed_at).not.toBeNull();

    expect(await db.getItemSecret("item-a")).toEqual({ access_token: "access-sandbox-aaa" });
    expect(await db.getItemSecret("item-b")).toEqual({ access_token: "access-sandbox-bbb" });
    const items = await db.listItems();
    expect(items.find((i) => i.item_id === "item-a")).toMatchObject({ cursor: "cursor-a", status: "active", liabilities_status: "ok" });
    expect(items.find((i) => i.item_id === "item-b")).toMatchObject({ status: "needs_relink", last_error: "ITEM_LOGIN_REQUIRED" });
    expect(await db.countTransactions()).toBe(5);
    expect((await db.listCardRows()).map((c) => c.id).sort()).toEqual(["acc-a", "acc-b"]);

    // Both signed-in devices stay signed in, each on its own transport.
    const { requireSession } = await import("@/lib/auth/session");
    const cookie = await requireSession(makeReq("/api/items", { token: fx.cookieToken }));
    expect(cookie.ok && cookie.session).toMatchObject({ transport: "cookie", user_id: owner.id });
    const bearer = await requireSession(
      makeReq("/api/items", { origin: null, headers: { authorization: `Bearer ${fx.bearerToken}` } })
    );
    expect(bearer.ok && bearer.session).toMatchObject({ transport: "bearer", user_id: owner.id });
    expect((await db.getSession(sha256Hex(fx.bearerToken)))?.kind).toBe("bearer");

    const passkey = await db.getPasskey("cred-1");
    expect(passkey).toMatchObject({ counter: 7, transports: ["internal"], backed_up: true, label: "Laptop" });
    expect(passkey!.public_key.equals(PASSKEY_KEY)).toBe(true);
    expect((await db.listPasskeys()).map((p) => p.id)).toEqual(["cred-1"]);

    expect(await db.countRecoveryCodes()).toEqual({ total: 3, remaining: 2 });
    expect(await db.consumeRecoveryCode(fx.recoveryHashes[1])).toBe(false); // already used before
    expect(await db.consumeRecoveryCode(fx.recoveryHashes[0])).toBe(true);

    expect(await db.consumeChallenge("ch-1", "auth", new Date().toISOString())).toBe("challenge-value");

    // The Plaid client_user_id moved to the owner's settings and is still the one Plaid knows.
    expect(await db.getSetting("plaid_client_user_id")).toBeNull();
    expect(await db.getUserSetting("plaid_client_user_id")).toBe(CLIENT_USER_ID);
    const { getOrCreateClientUserId } = await import("@/lib/plaid-user");
    expect(await getOrCreateClientUserId()).toBe(CLIENT_USER_ID);
  });

  it("deleting the owner cascades every owned row and keeps security_log", async () => {
    const fx = await buildV7Fixture();
    const { db } = await loadApp({ DB_PATH: fx.dbPath });
    const owner = await db.getOwner();

    const raw = open(fx.dbPath, false);
    try {
      raw.pragma("foreign_keys = ON");
      raw.prepare("DELETE FROM users WHERE id = ?").run(owner.id);
      for (const t of Object.keys(OWNED)) {
        if (t === "security_log") continue;
        expect(count(raw, t), t).toBe(0);
      }
      expect(count(raw, "account_fields")).toBe(0);
      expect(count(raw, "users")).toBe(0);
      // Audit rows survive, still naming the (now deleted) user id.
      expect(count(raw, "security_log", `WHERE user_id = '${owner.id}'`)).toBe(OWNED.security_log);
      expect(count(raw, "settings")).toBe(1);
      expect(raw.pragma("foreign_key_check")).toEqual([]);
    } finally {
      raw.close();
    }
  });

  it("is atomic: a foreign key violation aborts the step and leaves the version 7 database untouched", async () => {
    const fx = await buildV7Fixture({ orphanTransaction: true });
    await expect(loadApp({ DB_PATH: fx.dbPath })).rejects.toThrow(
      /Migration 8 \(users\) left 1 foreign key violation\(s\) in: transactions/
    );

    const raw = open(fx.dbPath);
    try {
      const ids = (raw.prepare("SELECT id FROM _migrations ORDER BY id").all() as Array<{ id: number }>).map((r) => r.id);
      expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7]);
      const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
      expect(tables).not.toContain("users");
      expect(tables).not.toContain("user_settings");
      expect(tables.filter((t) => t.endsWith("_new"))).toEqual([]);
      expect(count(raw, "transactions")).toBe(6);
      expect(count(raw, "plaid_items")).toBe(2);
      expect(count(raw, "auth_state", "WHERE id = 1")).toBe(1);
      expect(count(raw, "settings", "WHERE key = 'plaid_client_user_id'")).toBe(1);
      expect(raw.pragma("integrity_check", { simple: true })).toBe("ok");
    } finally {
      raw.close();
    }
  });
});

describe("migration 0008 users (fresh database)", () => {
  it("always creates the owner, so first-run setup has a user to attach factors to", async () => {
    const { db, dir } = await loadApp(REQUIRED_ENV);
    const owner = await db.getOwner();
    expect(owner).toMatchObject({ email: null, role: "owner", status: "active" });
    expect(await db.listUsers()).toHaveLength(1);
    expect(await db.getUserById(owner.id)).toEqual(owner);
    expect(await db.getUserById("nope")).toBeNull();

    // No factor yet; enrolling attaches to the owner.
    const { factorStatus, noFactors } = await import("@/lib/auth/factors");
    expect(noFactors(await factorStatus())).toBe(true);
    await db.upsertAuthState({ totp_secret_ct: "ct", totp_confirmed_at: new Date().toISOString() });
    await db.replaceRecoveryCodes(["h1", "h2"]);
    expect((await factorStatus()).totp).toBe(true);

    const raw = open(path.join(dir, "test.sqlite"));
    try {
      expect(raw.prepare("SELECT user_id FROM auth_state").all()).toEqual([{ user_id: owner.id }]);
      expect(raw.prepare("SELECT DISTINCT user_id FROM recovery_codes").all()).toEqual([{ user_id: owner.id }]);
      expect(raw.pragma("foreign_key_check")).toEqual([]);
    } finally {
      raw.close();
    }
  });

  it("each fresh database gets its own owner id", async () => {
    const a = (await (await loadApp()).db.getOwner()).id;
    const b = (await (await loadApp()).db.getOwner()).id;
    expect(a).not.toBe(b);
  });

  it("every repo insert writes the owner's user_id", async () => {
    const { db, dir } = await loadApp();
    const owner = await db.getOwner();
    const iso = new Date().toISOString();
    const later = new Date(Date.now() + 60_000).toISOString();

    await db.insertItem({ id: "row-1", access_token: "access-sandbox-x", item_id: "item-1", institution_name: null, institution_id: null });
    const card = makeCard("pa-1");
    const accIds = await db.upsertAccounts("item-1", "plaid", [card]);
    await db.upsertAccounts("item-1", "plaid", [card]); // update path keeps the owner
    await db.replaceAccountFields(accIds["pa-1"], "plaid", card.fields);
    const txRow = {
      id: "tx-1", account_id: "pa-1", item_id: "item-1", name: "X", amount: 1, iso_currency_code: "CAD",
      date: "2026-10-01", plaid_category: null, plaid_category_detailed: null, merchant_name: null,
      logo_url: null, bucket: "food" as const, pending: false,
    };
    await db.upsertAddedTransactions([txRow]);
    await db.applyTransactionPage({ added: [{ ...txRow, id: "tx-2" }], modified: [], removedIds: [] });
    await db.createSession({ id: "s-1", created_at: iso, last_seen_at: iso, expires_at: later, kind: "cookie" });
    await db.upsertAuthState({ webauthn_user_id: "h" });
    await db.insertPasskey({ id: "cred-1", public_key: Buffer.from("k"), counter: 0, transports: null, device_type: null, backed_up: null, label: null });
    await db.replaceRecoveryCodes(["h1"]);
    await db.createChallenge({ id: "ch-1", kind: "reg", challenge: "c", expires_at: later });
    await db.appendSecurityLog({ event: "by_default" });
    await db.appendSecurityLog({ event: "system", user_id: null });
    await db.setUserSetting("k", "v");

    const raw = open(path.join(dir, "test.sqlite"));
    try {
      for (const t of ["plaid_items", "accounts", "transactions", "sessions", "auth_state", "passkeys", "recovery_codes", "auth_challenges", "user_settings"]) {
        const rows = raw.prepare(`SELECT user_id FROM ${t}`).all() as Array<{ user_id: string | null }>;
        expect(rows.length, t).toBeGreaterThan(0);
        expect(rows.every((r) => r.user_id === owner.id), t).toBe(true);
      }
      expect(count(raw, "transactions")).toBe(2);
      expect(
        raw.prepare("SELECT event, user_id FROM security_log WHERE event IN ('by_default', 'system') ORDER BY id").all()
      ).toEqual([
        { event: "by_default", user_id: owner.id },
        { event: "system", user_id: null },
      ]);
    } finally {
      raw.close();
    }

    // A transaction for an item that does not exist is still refused loudly, not skipped.
    await expect(db.upsertAddedTransactions([{ ...txRow, id: "tx-x", item_id: "no-such-item" }])).rejects.toThrow(
      /FOREIGN KEY/
    );
    expect(await db.countTransactions()).toBe(2);
  });
});

describe("users repo", () => {
  it("creates members, keeps a single owner, enforces unique emails and separates user settings", async () => {
    const { db, dir } = await loadApp();
    const owner = await db.getOwner();
    const member = await db.createUser({ email: "tester@example.com" });
    expect(member).toMatchObject({ email: "tester@example.com", role: "member", status: "active" });
    expect(await db.getUserById(member.id)).toEqual(member);
    expect((await db.listUsers()).map((u) => u.id).sort()).toEqual([owner.id, member.id].sort());
    expect((await db.getOwner()).id).toBe(owner.id);

    await expect(db.createUser({ email: "tester@example.com" })).rejects.toThrow(/UNIQUE/);
    const anon = await db.createUser(); // email is optional; several NULLs are fine
    expect(anon.email).toBeNull();
    expect((await db.createUser({ status: "disabled" })).status).toBe("disabled");

    await db.setUserSetting("k", "owner-value");
    await db.setUserSetting("k", "member-value", member.id);
    expect(await db.getUserSetting("k")).toBe("owner-value");
    expect(await db.getUserSetting("k", member.id)).toBe("member-value");
    expect(await db.getUserSetting("k", anon.id)).toBeNull();

    const raw = open(path.join(dir, "test.sqlite"), false);
    try {
      raw.pragma("foreign_keys = ON");
      const insert = (role: string, status: string) =>
        raw.prepare("INSERT INTO users (id, role, status, created_at) VALUES (?, ?, ?, 'now')").run(`${role}-${status}`, role, status);
      expect(() => insert("owner", "active")).toThrow(/UNIQUE/); // second owner
      expect(() => insert("admin", "active")).toThrow(/CHECK/);
      expect(() => insert("member", "banned")).toThrow(/CHECK/);
      expect(() =>
        raw.prepare("INSERT INTO user_settings (user_id, key, value, updated_at) VALUES ('ghost', 'k', 'v', 'now')").run()
      ).toThrow(/FOREIGN KEY/);
    } finally {
      raw.close();
    }
  });
});
