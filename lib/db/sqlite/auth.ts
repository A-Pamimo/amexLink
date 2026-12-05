import type Database from "better-sqlite3";
import type {
  AuthRepo,
  AuthStatePatch,
  AuthStateRow,
  PasskeyInsert,
  PasskeyRow,
  SessionInsert,
  SessionRow,
} from "../../db";
import type { OwnerId } from "./users";

interface PasskeyDbRow {
  id: string;
  public_key: Buffer;
  counter: number;
  transports: string | null;
  device_type: string | null;
  backed_up: number | null;
  label: string | null;
  created_at: string;
  last_used_at: string | null;
}

function rowToPasskey(r: PasskeyDbRow): PasskeyRow {
  let transports: string[] | null = null;
  if (r.transports) {
    try {
      const parsed = JSON.parse(r.transports);
      if (Array.isArray(parsed)) transports = parsed.filter((t) => typeof t === "string");
    } catch {
      transports = null;
    }
  }
  return {
    id: r.id,
    public_key: Buffer.from(r.public_key),
    counter: r.counter,
    transports,
    device_type: r.device_type ?? null,
    backed_up: r.backed_up === null ? null : r.backed_up === 1,
    label: r.label ?? null,
    created_at: r.created_at,
    last_used_at: r.last_used_at ?? null,
  };
}

/**
 * Stage 1.1: every row written here carries `user_id`, and the per-user reads and writes
 * (auth_state, passkey list, recovery codes) are limited to one user. That user is the single
 * owner for now: `ownerId()` is the default wherever a caller does not name one.
 * Stage 1.2 replaces this default with the caller's user_id.
 * Lookups by a row's own secret-derived id (session hash, credential id, challenge id) stay
 * global: they are how a request is matched to its user in the first place.
 */
export function authRepo(db: Database.Database, ownerId: OwnerId): AuthRepo {
  // sessions
  const createSessionStmt = db.prepare(`
    INSERT INTO sessions (id, created_at, last_seen_at, expires_at, kind, user_id)
    VALUES (@id, @created_at, @last_seen_at, @expires_at, @kind, @user_id)
  `);
  const getSessionStmt = db.prepare(
    `SELECT id, created_at, last_seen_at, expires_at, kind, user_id FROM sessions WHERE id = ?`
  );
  const touchSessionStmt = db.prepare(`UPDATE sessions SET last_seen_at = ? WHERE id = ?`);
  const deleteSessionStmt = db.prepare(`DELETE FROM sessions WHERE id = ?`);
  const deleteAllSessionsStmt = db.prepare(`DELETE FROM sessions`);
  const purgeSessionsStmt = db.prepare(`DELETE FROM sessions WHERE expires_at <= ?`);

  // auth_state
  const getAuthStateStmt = db.prepare(
    `SELECT totp_secret_ct, totp_confirmed_at, totp_last_step, webauthn_user_id, updated_at
     FROM auth_state WHERE user_id = ?`
  );
  const upsertAuthStateStmt = db.prepare(`
    INSERT INTO auth_state (user_id, totp_secret_ct, totp_confirmed_at, totp_last_step, webauthn_user_id, updated_at)
    VALUES (@user_id, @totp_secret_ct, @totp_confirmed_at, @totp_last_step, @webauthn_user_id, @updated_at)
    ON CONFLICT(user_id) DO UPDATE SET
      totp_secret_ct = excluded.totp_secret_ct,
      totp_confirmed_at = excluded.totp_confirmed_at,
      totp_last_step = excluded.totp_last_step,
      webauthn_user_id = excluded.webauthn_user_id,
      updated_at = excluded.updated_at
  `);
  const upsertAuthState = db.transaction((patch: AuthStatePatch): AuthStateRow => {
    const user_id = ownerId();
    const cur = (getAuthStateStmt.get(user_id) as AuthStateRow | undefined) ?? {
      totp_secret_ct: null,
      totp_confirmed_at: null,
      totp_last_step: null,
      webauthn_user_id: null,
      updated_at: "",
    };
    const next: AuthStateRow = {
      totp_secret_ct: patch.totp_secret_ct !== undefined ? patch.totp_secret_ct : cur.totp_secret_ct,
      totp_confirmed_at:
        patch.totp_confirmed_at !== undefined ? patch.totp_confirmed_at : cur.totp_confirmed_at,
      totp_last_step: patch.totp_last_step !== undefined ? patch.totp_last_step : cur.totp_last_step,
      webauthn_user_id:
        patch.webauthn_user_id !== undefined ? patch.webauthn_user_id : cur.webauthn_user_id,
      updated_at: new Date().toISOString(),
    };
    upsertAuthStateStmt.run({ ...next, user_id });
    return next;
  });

  // passkeys
  const PK_COLS =
    "id, public_key, counter, transports, device_type, backed_up, label, created_at, last_used_at";
  const listPasskeysStmt = db.prepare(
    `SELECT ${PK_COLS} FROM passkeys WHERE user_id = ? ORDER BY created_at ASC`
  );
  const getPasskeyStmt = db.prepare(`SELECT ${PK_COLS} FROM passkeys WHERE id = ?`);
  const insertPasskeyStmt = db.prepare(`
    INSERT INTO passkeys (id, public_key, counter, transports, device_type, backed_up, label, created_at, last_used_at, user_id)
    VALUES (@id, @public_key, @counter, @transports, @device_type, @backed_up, @label, @created_at, NULL, @user_id)
  `);
  const updateCounterStmt = db.prepare(
    `UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?`
  );
  const deletePasskeyStmt = db.prepare(`DELETE FROM passkeys WHERE id = ?`);

  // recovery codes
  const deleteCodesStmt = db.prepare(`DELETE FROM recovery_codes WHERE user_id = ?`);
  const insertCodeStmt = db.prepare(
    `INSERT INTO recovery_codes (code_hash, used_at, created_at, user_id) VALUES (?, NULL, ?, ?)`
  );
  const consumeCodeStmt = db.prepare(
    `UPDATE recovery_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND user_id = ?`
  );
  const countCodesStmt = db.prepare(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN used_at IS NULL THEN 1 ELSE 0 END) AS remaining
     FROM recovery_codes WHERE user_id = ?`
  );
  const replaceCodes = db.transaction((hashes: string[]) => {
    const user_id = ownerId();
    deleteCodesStmt.run(user_id);
    const now = new Date().toISOString();
    for (const h of hashes) insertCodeStmt.run(h, now, user_id);
  });

  // challenges
  const createChallengeStmt = db.prepare(`
    INSERT INTO auth_challenges (id, kind, challenge, expires_at, consumed_at, user_id)
    VALUES (@id, @kind, @challenge, @expires_at, NULL, @user_id)
  `);
  const getChallengeStmt = db.prepare(
    `SELECT challenge FROM auth_challenges
     WHERE id = ? AND kind = ? AND consumed_at IS NULL AND expires_at > ?`
  );
  const consumeChallengeStmt = db.prepare(
    `UPDATE auth_challenges SET consumed_at = ?
     WHERE id = ? AND kind = ? AND consumed_at IS NULL AND expires_at > ?`
  );
  const consumeChallenge = db.transaction((id: string, kind: string, now: string): string | null => {
    const row = getChallengeStmt.get(id, kind, now) as { challenge: string } | undefined;
    if (!row) return null;
    const res = consumeChallengeStmt.run(now, id, kind, now);
    return res.changes === 1 ? row.challenge : null;
  });
  const purgeChallengesStmt = db.prepare(
    `DELETE FROM auth_challenges WHERE expires_at <= ? OR consumed_at IS NOT NULL`
  );

  return {
    async createSession(row: SessionInsert) {
      createSessionStmt.run({ ...row, user_id: row.user_id ?? ownerId() });
    },
    async getSession(id) {
      const r = getSessionStmt.get(id) as SessionRow | undefined;
      return r ?? null;
    },
    async touchSession(id, last_seen_at) {
      touchSessionStmt.run(last_seen_at, id);
    },
    async deleteSession(id) {
      deleteSessionStmt.run(id);
    },
    async deleteAllSessions() {
      return deleteAllSessionsStmt.run().changes;
    },
    async purgeExpiredSessions(now) {
      return purgeSessionsStmt.run(now).changes;
    },

    async getAuthState() {
      const r = getAuthStateStmt.get(ownerId()) as AuthStateRow | undefined;
      return r ?? null;
    },
    async upsertAuthState(patch) {
      return upsertAuthState(patch);
    },

    async listPasskeys() {
      return (listPasskeysStmt.all(ownerId()) as PasskeyDbRow[]).map(rowToPasskey);
    },
    async getPasskey(id) {
      const r = getPasskeyStmt.get(id) as PasskeyDbRow | undefined;
      return r ? rowToPasskey(r) : null;
    },
    async insertPasskey(row: PasskeyInsert) {
      insertPasskeyStmt.run({
        id: row.id,
        public_key: row.public_key,
        counter: row.counter,
        transports: row.transports ? JSON.stringify(row.transports) : null,
        device_type: row.device_type ?? null,
        backed_up: row.backed_up === null ? null : row.backed_up ? 1 : 0,
        label: row.label ?? null,
        created_at: new Date().toISOString(),
        user_id: ownerId(),
      });
    },
    async updatePasskeyCounter(id, counter, last_used_at) {
      updateCounterStmt.run(counter, last_used_at, id);
    },
    async deletePasskey(id) {
      deletePasskeyStmt.run(id);
    },

    async replaceRecoveryCodes(hashes) {
      replaceCodes(hashes);
    },
    async consumeRecoveryCode(hash) {
      return consumeCodeStmt.run(new Date().toISOString(), hash, ownerId()).changes === 1;
    },
    async countRecoveryCodes() {
      const r = countCodesStmt.get(ownerId()) as { total: number; remaining: number | null };
      return { total: r.total, remaining: r.remaining ?? 0 };
    },

    async createChallenge(row) {
      createChallengeStmt.run({ ...row, user_id: ownerId() });
    },
    async consumeChallenge(id, kind, now) {
      return consumeChallenge(id, kind, now);
    },
    async purgeChallenges(now) {
      return purgeChallengesStmt.run(now).changes;
    },
  };
}
