// garmin/store.js — Garmin tables + AES-256-GCM encryption of credentials at rest.
//
// Ciphertext layout (BYTEA): [keyVersion:1][iv:12][tag:16][ciphertext:n]
//   - a fresh random 12-byte IV per value
//   - the AAD binds each value to its row and column ("<user_id>:<provider>:<field>"),
//     so a ciphertext copied into another user's row or another column fails to decrypt
//   - the leading version byte lets the key rotate: GARMIN_ENC_KEY (+ GARMIN_ENC_KEY_VERSION,
//     default 1) encrypts; GARMIN_ENC_KEY_PREV (+ _PREV_VERSION) is still accepted for decrypting.
//
// Secrets never leave this module in an error message: every failure is a fixed string.

const crypto = require('crypto');

const PROVIDERS = ['personal', 'business'];
const IV_LEN = 12;
const TAG_LEN = 16;

class CryptoUnavailable extends Error {
  constructor() { super('Garmin encryption key is not configured'); this.code = 'ENC_KEY_MISSING'; }
}
class DecryptError extends Error {
  constructor(msg = 'Stored credential could not be decrypted') { super(msg); this.code = 'DECRYPT_FAILED'; }
}

function parseKey(b64) {
  if (typeof b64 !== 'string' || !b64.trim()) return null;
  const buf = Buffer.from(b64.trim(), 'base64');
  return buf.length === 32 ? buf : null;
}

function parseVersion(v, dflt) {
  if (v === undefined || v === '') return dflt;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 255 ? n : null;
}

// Builds the keyring from env. Returns null (feature off, fail closed) if the
// current key is missing or malformed.
function loadKeyring(env = process.env) {
  const cur = parseKey(env.GARMIN_ENC_KEY);
  const curVer = parseVersion(env.GARMIN_ENC_KEY_VERSION, 1);
  if (!cur || !curVer) return null;
  const keys = new Map([[curVer, cur]]);
  const prev = parseKey(env.GARMIN_ENC_KEY_PREV);
  const prevVer = parseVersion(env.GARMIN_ENC_KEY_PREV_VERSION, curVer === 1 ? null : curVer - 1);
  if (prev && prevVer && prevVer !== curVer) keys.set(prevVer, prev);
  return { current: curVer, keys };
}

function createCipher(keyring) {
  function encrypt(plaintext, aad) {
    if (!keyring) throw new CryptoUnavailable();
    const key = keyring.keys.get(keyring.current);
    const iv = crypto.randomBytes(IV_LEN);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LEN });
    c.setAAD(Buffer.from(String(aad), 'utf8'));
    const ct = Buffer.concat([c.update(String(plaintext), 'utf8'), c.final()]);
    return Buffer.concat([Buffer.from([keyring.current]), iv, c.getAuthTag(), ct]);
  }

  function decrypt(blob, aad) {
    if (!keyring) throw new CryptoUnavailable();
    if (!Buffer.isBuffer(blob) || blob.length < 1 + IV_LEN + TAG_LEN) throw new DecryptError();
    const key = keyring.keys.get(blob[0]);
    if (!key) throw new DecryptError('Stored credential uses an unknown key version');
    const iv = blob.subarray(1, 1 + IV_LEN);
    const tag = blob.subarray(1 + IV_LEN, 1 + IV_LEN + TAG_LEN);
    const ct = blob.subarray(1 + IV_LEN + TAG_LEN);
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LEN });
      d.setAAD(Buffer.from(String(aad), 'utf8'));
      d.setAuthTag(tag);
      return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
    } catch {
      throw new DecryptError();
    }
  }

  return { encrypt, decrypt, enabled: !!keyring };
}

const aadFor = (userId, provider, field) => `${userId}:${provider}:${field}`;

// ---------- schema ----------

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS garmin_connections (
     user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     provider          TEXT NOT NULL CHECK (provider IN ('personal','business')),
     secret_enc        BYTEA,
     secret_expires_at TIMESTAMPTZ,
     access_enc        BYTEA,
     access_expires_at TIMESTAMPTZ,
     scopes            TEXT[],
     garmin_user_id    TEXT,
     last_sync_at      TIMESTAMPTZ,
     last_error        TEXT,
     sync_started_at   TIMESTAMPTZ,  -- the sync claim (see claimSync); NULL = idle
     created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     PRIMARY KEY (user_id, provider)
   )`,
  `ALTER TABLE garmin_connections ADD COLUMN IF NOT EXISTS sync_started_at TIMESTAMPTZ`,
  // Business webhooks identify the athlete by Garmin's user id.
  `CREATE INDEX IF NOT EXISTS idx_garmin_conn_guid ON garmin_connections(provider, garmin_user_id)`,
  `CREATE TABLE IF NOT EXISTS garmin_daily (
     user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     provider   TEXT NOT NULL CHECK (provider IN ('personal','business')),
     date       DATE NOT NULL,
     kind       TEXT NOT NULL CHECK (char_length(kind) BETWEEN 1 AND 64),
     payload    JSONB NOT NULL,
     fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     PRIMARY KEY (user_id, provider, date, kind)
   )`,
  // OAuth2 sign-in state, server-side (no cookies: the frontend is cross-site and auth is a
  // Bearer token). Only a SHA-256 of `state` is stored; the PKCE verifier is encrypted and
  // bound to the user and the state. Rows are single use and expire after 10 minutes.
  `CREATE TABLE IF NOT EXISTS garmin_oauth_states (
     state_hash   TEXT PRIMARY KEY,
     user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     provider     TEXT NOT NULL CHECK (provider IN ('personal','business')),
     verifier_enc BYTEA NOT NULL,
     expires_at   TIMESTAMPTZ NOT NULL,
     created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_garmin_oauth_user ON garmin_oauth_states(user_id, created_at DESC)`,
];

const SYNC_CLAIM_TTL = '10 minutes';
const OAUTH_STATE_TTL_S = 600;
const OAUTH_MAX_PENDING = 5;

// The run_activities changes Garmin needs. A1 owns running.js and applies these there;
// they are exported so tests (and A1) use the exact same statements. Idempotent.
const RUNNING_MIGRATION = [
  `ALTER TABLE run_activities ADD COLUMN IF NOT EXISTS external_id TEXT`,
  `ALTER TABLE run_activities DROP CONSTRAINT IF EXISTS run_activities_source_check`,
  `ALTER TABLE run_activities ADD CONSTRAINT run_activities_source_check
     CHECK (source IN ('manual','gpx','route','garmin'))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_run_activities_external
     ON run_activities(user_id, external_id)`,
];

function createStore({ query, cipher }) {
  const ready = SCHEMA.reduce((p, sql) => p.then(() => query(sql)), Promise.resolve());

  async function getConnection(userId, provider) {
    const r = await query(`SELECT * FROM garmin_connections WHERE user_id=$1 AND provider=$2`, [userId, provider]);
    return r.rows[0] || null;
  }

  async function listConnections(userId) {
    const r = await query(`SELECT * FROM garmin_connections WHERE user_id=$1`, [userId]);
    return r.rows;
  }

  async function listAllConnections(provider) {
    const r = await query(`SELECT * FROM garmin_connections WHERE provider=$1 ORDER BY user_id`, [provider]);
    return r.rows;
  }

  // Creates or replaces a connection. Replacing a secret drops the old access token.
  async function saveConnection(userId, provider, { secret, secretExpiresAt = null, access = null,
    accessExpiresAt = null, scopes = null, garminUserId = null }) {
    const secretEnc = secret == null ? null : cipher.encrypt(secret, aadFor(userId, provider, 'secret'));
    const accessEnc = access == null ? null : cipher.encrypt(access, aadFor(userId, provider, 'access'));
    await query(
      `INSERT INTO garmin_connections
         (user_id, provider, secret_enc, secret_expires_at, access_enc, access_expires_at, scopes, garmin_user_id, last_error)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL)
       ON CONFLICT (user_id, provider) DO UPDATE SET
         secret_enc=EXCLUDED.secret_enc, secret_expires_at=EXCLUDED.secret_expires_at,
         access_enc=EXCLUDED.access_enc, access_expires_at=EXCLUDED.access_expires_at,
         scopes=EXCLUDED.scopes, garmin_user_id=EXCLUDED.garmin_user_id,
         last_error=NULL, updated_at=NOW()`,
      [userId, provider, secretEnc, secretExpiresAt, accessEnc, accessExpiresAt, scopes, garminUserId]
    );
  }

  async function saveAccess(userId, provider, access, expiresAt) {
    const enc = cipher.encrypt(access, aadFor(userId, provider, 'access'));
    await query(
      `UPDATE garmin_connections SET access_enc=$3, access_expires_at=$4, updated_at=NOW()
        WHERE user_id=$1 AND provider=$2`,
      [userId, provider, enc, expiresAt]
    );
  }

  const readSecret = (conn) => (conn.secret_enc ? cipher.decrypt(conn.secret_enc, aadFor(conn.user_id, conn.provider, 'secret')) : null);
  const readAccess = (conn) => (conn.access_enc ? cipher.decrypt(conn.access_enc, aadFor(conn.user_id, conn.provider, 'access')) : null);

  async function markSynced(userId, provider, at = new Date()) {
    await query(`UPDATE garmin_connections SET last_sync_at=$3, last_error=NULL, updated_at=NOW()
                  WHERE user_id=$1 AND provider=$2`, [userId, provider, at]);
  }

  // `message` must be one of our own fixed strings — never upstream text, never a secret.
  async function markError(userId, provider, message) {
    await query(`UPDATE garmin_connections SET last_error=$3, updated_at=NOW() WHERE user_id=$1 AND provider=$2`,
      [userId, provider, String(message).slice(0, 300)]);
  }

  async function deleteConnection(userId, provider) {
    const r = await query(`DELETE FROM garmin_connections WHERE user_id=$1 AND provider=$2`, [userId, provider]);
    return r.rowCount > 0;
  }

  // Atomic, cross-instance sync claim. Returns the claimed row (with sync_started_at set),
  // or null if another sync holds a claim younger than 10 minutes. A crashed sync's claim
  // simply expires. No advisory locks: query() takes a new pool client on every call.
  async function claimSync(userId, provider) {
    const r = await query(
      // Millisecond precision so the JS Date we get back matches exactly in releaseSync().
      `UPDATE garmin_connections SET sync_started_at=date_trunc('milliseconds', clock_timestamp())
        WHERE user_id=$1 AND provider=$2
          AND (sync_started_at IS NULL OR sync_started_at < NOW() - interval '${SYNC_CLAIM_TTL}')
        RETURNING *`,
      [userId, provider]
    );
    return r.rows[0] || null;
  }

  // Releases only our own claim (matched on its timestamp), never a newer one.
  async function releaseSync(userId, provider, claimedAt) {
    await query(
      `UPDATE garmin_connections SET sync_started_at=NULL
        WHERE user_id=$1 AND provider=$2 AND sync_started_at=$3`,
      [userId, provider, claimedAt]
    );
  }

  const stateHash = (state) => crypto.createHash('sha256').update(String(state)).digest('hex');
  const verifierAad = (userId, provider, hash) => `${userId}:${provider}:oauth:${hash}`;

  async function saveOAuthState(userId, provider, state, verifier) {
    const hash = stateHash(state);
    await query(`DELETE FROM garmin_oauth_states WHERE expires_at < NOW()`);
    // Keep at most a few pending sign-ins per user.
    await query(
      `DELETE FROM garmin_oauth_states WHERE user_id=$1 AND state_hash IN (
         SELECT state_hash FROM garmin_oauth_states WHERE user_id=$1
          ORDER BY created_at DESC OFFSET $2)`,
      [userId, OAUTH_MAX_PENDING - 1]
    );
    await query(
      `INSERT INTO garmin_oauth_states (state_hash, user_id, provider, verifier_enc, expires_at)
       VALUES ($1,$2,$3,$4, NOW() + make_interval(secs => $5))`,
      [hash, userId, provider, cipher.encrypt(verifier, verifierAad(userId, provider, hash)), OAUTH_STATE_TTL_S]
    );
  }

  // Single use: the row is deleted by the same statement that reads it, and only if it belongs
  // to this user and hasn't expired. Returns the PKCE verifier, or null.
  async function takeOAuthState(userId, provider, state) {
    if (typeof state !== 'string' || !state || state.length > 256) return null;
    const hash = stateHash(state);
    const r = await query(
      `DELETE FROM garmin_oauth_states
        WHERE state_hash=$1 AND user_id=$2 AND provider=$3 AND expires_at > NOW()
        RETURNING verifier_enc`,
      [hash, userId, provider]
    );
    if (!r.rows[0]) return null;
    try { return cipher.decrypt(r.rows[0].verifier_enc, verifierAad(userId, provider, hash)); } catch { return null; }
  }

  async function findByGarminUserId(provider, garminUserId) {
    const r = await query(`SELECT * FROM garmin_connections WHERE provider=$1 AND garmin_user_id=$2`, [provider, String(garminUserId)]);
    return r.rows[0] || null;
  }

  // Raw health records, stored as-is (not modelled yet).
  async function saveDailies(userId, provider, records) {
    let n = 0;
    for (const rec of records) {
      await query(
        `INSERT INTO garmin_daily (user_id, provider, date, kind, payload) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (user_id, provider, date, kind) DO UPDATE SET payload=EXCLUDED.payload, fetched_at=NOW()`,
        [userId, provider, rec.date, rec.kind, JSON.stringify(rec.payload)]
      );
      n++;
    }
    return n;
  }

  return {
    ready, getConnection, listConnections, listAllConnections, saveConnection, saveAccess,
    readSecret, readAccess, markSynced, markError, deleteConnection, findByGarminUserId, saveDailies,
    claimSync, releaseSync, saveOAuthState, takeOAuthState,
  };
}

module.exports = {
  PROVIDERS, SCHEMA, RUNNING_MIGRATION, loadKeyring, createCipher, createStore, aadFor,
  CryptoUnavailable, DecryptError,
};
