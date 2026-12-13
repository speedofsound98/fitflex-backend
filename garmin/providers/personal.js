// garmin/providers/personal.js — Garmin Personal API (owner's own account, pull only).
//
// Auth: the user's Personal API key (shown once by Garmin, lifetime 30–365 days) is exchanged for a
// 24 h access token. There is no refresh token: a new token is minted from the key when needed.
// The key and token are stored encrypted by store.js and are never returned, logged or put in errors.
//
// ENDPOINTS: the activity/health paths come from Garmin's Swagger page and are NOT guessed here.
// Until they are filled in, fetchActivities/fetchDailies throw ProviderError('NOT_CONFIGURED').

const { ProviderError, createHttp } = require('./common');

const ORIGIN = 'https://personal.connectapi.garmin.com';
const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token';
const TOKEN_REUSE_MARGIN_MS = 5 * 60 * 1000;
const DEFAULT_TOKEN_TTL_S = 24 * 3600;

// TODO(A2): fill from developer.garmin.com/gc-developer-program/personal/swagger-docs/ (pasted by the owner).
// When mapping an activity to a NormalizedActivity: external_id = `garmin:${activityId}`, and
// title = Garmin's activity name (ingest.js keeps it; it only invents "Morning Run" when absent).
const ENDPOINTS = null;

const API_KEY_RE = /^[\x21-\x7e]{16,2048}$/; // printable ASCII, no whitespace

function createPersonalProvider({ store, fetch, sleep, now = () => Date.now(), endpoints = ENDPOINTS } = {}) {
  const http = createHttp({ origins: [ORIGIN], fetch, sleep });

  // Swaps the API key for an access token. Never includes the key in an error.
  async function exchange(apiKey) {
    const res = await http.request(ORIGIN, TOKEN_PATH, {
      method: 'POST',
      headers: { Authorization: `ApiKey ${apiKey}`, Accept: 'application/json' },
      maxBytes: 64 * 1024,
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) throw new ProviderError('KEY_REJECTED', res.status);
      throw new ProviderError('UPSTREAM', res.status);
    }
    // TODO(A2): confirm the response field names against the Swagger page.
    const d = res.data || {};
    const token = d.access_token ?? d.accessToken ?? d.token;
    if (typeof token !== 'string' || !token || token.length > 8192) throw new ProviderError('BAD_RESPONSE', res.status);
    const ttl = Number(d.expires_in ?? d.expiresIn);
    const ttlS = Number.isFinite(ttl) && ttl > 60 && ttl <= 7 * 86400 ? ttl : DEFAULT_TOKEN_TTL_S;
    return { token, expiresAt: new Date(now() + ttlS * 1000) };
  }

  // Reuses the stored token while it has > 5 min left; otherwise mints a new one from the key.
  async function getToken(conn) {
    if (conn.secret_expires_at && new Date(conn.secret_expires_at).getTime() <= now()) {
      throw new ProviderError('KEY_EXPIRED');
    }
    if (conn.access_enc && conn.access_expires_at
        && new Date(conn.access_expires_at).getTime() - now() > TOKEN_REUSE_MARGIN_MS) {
      return store.readAccess(conn);
    }
    const apiKey = store.readSecret(conn);
    let t;
    try {
      t = await exchange(apiKey);
    } catch (e) {
      // A key that used to work and is now refused has almost always expired or been revoked.
      if (e.code === 'KEY_REJECTED') throw new ProviderError('KEY_EXPIRED', e.status);
      throw e;
    }
    await store.saveAccess(conn.user_id, 'personal', t.token, t.expiresAt);
    return t.token;
  }

  function readConnectBody(body) {
    const apiKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
    if (!API_KEY_RE.test(apiKey)) return { error: 'Paste the API key exactly as Garmin showed it' };
    let expiresAt = null;
    if (body.expiresAt != null && body.expiresAt !== '') {
      const d = new Date(body.expiresAt);
      if (Number.isNaN(d.getTime()) || d.getTime() <= now() || d.getTime() > now() + 366 * 86400e3) {
        return { error: 'The key expiry date must be within the next year' };
      }
      expiresAt = d;
    }
    return { apiKey, expiresAt };
  }

  function requireEndpoints() {
    if (!endpoints) throw new ProviderError('NOT_CONFIGURED');
    return endpoints;
  }

  return {
    kind: 'personal',
    capabilities: { pull: true, push: false, courses: false, history: true },
    // Largest range one API call may cover; sync chunks longer ranges. TODO(A2): confirm from Swagger.
    maxRangeDays: 1,

    // The personal flow has no redirect: the UI asks the user to paste their key.
    async connectInit() {
      return { method: 'api_key' };
    },

    // Validates the key by exchanging it for a token, then stores both encrypted.
    async connectComplete(req) {
      const { apiKey, expiresAt, error } = readConnectBody(req.body);
      if (error) return { error };
      const t = await exchange(apiKey);
      await store.saveConnection(req.user.id, 'personal', {
        secret: apiKey, secretExpiresAt: expiresAt, access: t.token, accessExpiresAt: t.expiresAt,
      });
      return { connected: true };
    },

    async disconnect(userId) {
      return store.deleteConnection(userId, 'personal');
    },

    async fetchActivities(conn, { from: _from, to: _to }) {
      await getToken(conn); // surfaces an expired/revoked key first
      requireEndpoints();
      throw new ProviderError('NOT_CONFIGURED'); // replaced once the endpoint paths are known
    },

    async fetchDailies(conn, { from: _from, to: _to }) {
      await getToken(conn);
      requireEndpoints();
      throw new ProviderError('NOT_CONFIGURED');
    },

    _test: { exchange, getToken, readConnectBody },
  };
}

module.exports = { createPersonalProvider, ORIGIN, TOKEN_PATH };
