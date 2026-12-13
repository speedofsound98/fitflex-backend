// garmin/providers/business.js — STUB for the Garmin Connect Developer Program (business).
//
// Same interface as personal.js, so turning it on later is this file + config: no table, sync
// or UI changes. Every Garmin-facing method throws NotImplemented until the program approves us.
//
// Already designed in (and tested):
//   - OAuth2 authorization code + PKCE (S256) + a session-bound `state` (see oauth.js).
//     TODO(business): confirm Garmin's OAuth2 endpoints and whether they support PKCE.
//   - Webhook authenticity check (verifyWebhook) — runs before anything else touches the body.
//     TODO(business): replace the HMAC scheme below with exactly what Garmin documents
//     (header name, algorithm, or a shared secret / mutual TLS).
//   - garmin_connections.garmin_user_id maps webhook notifications to our users.

const crypto = require('crypto');
const { NotImplemented } = require('./common');

const SIGNATURE_HEADER = 'x-garmin-signature';

// HMAC-SHA256(secret, rawBody), hex. Constant-time compare. No secret configured → always false.
function verifyWebhook(rawBody, signature, secret) {
  if (!secret || !Buffer.isBuffer(rawBody) || typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  const given = Buffer.from(signature, 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function createBusinessProvider({ env = process.env } = {}) {
  return {
    kind: 'business',
    capabilities: { pull: true, push: true, courses: true, history: false },
    maxRangeDays: 1,

    // Given { state, codeChallenge } from oauth.begin(), returns { method: 'redirect', url }.
    async connectInit(_req, _oauth) {
      // TODO(business): build Garmin's authorize URL (hard-coded host) with client_id=env.GARMIN_CLIENT_ID,
      // redirect_uri, scope, state=_oauth.state, code_challenge=_oauth.codeChallenge, code_challenge_method=S256.
      throw new NotImplemented('Garmin business sign-in');
    },

    // Called only after oauth.verifyCallback() succeeded. Exchanges code + verifier for tokens,
    // stores the refresh token in secret_enc and Garmin's user id in garmin_user_id.
    async connectComplete(_req, _verified) {
      throw new NotImplemented('Garmin business token exchange');
    },

    async disconnect(_userId) {
      // TODO(business): call Garmin's deregistration endpoint, then store.deleteConnection().
      throw new NotImplemented('Garmin business disconnect');
    },

    async fetchActivities(_conn, _range) {
      throw new NotImplemented('Garmin business activity pull');
    },

    async fetchDailies(_conn, _range) {
      throw new NotImplemented('Garmin business health pull');
    },

    // Turns a verified webhook body into [{ garminUserId, kind: 'activities'|'dailies', from, to }].
    // The route answers 200 first; the returned jobs are queued and run in the background.
    async handleWebhook(_body) {
      throw new NotImplemented('Garmin business webhook parsing');
    },

    async pushCourse(_conn, _route) {
      throw new NotImplemented('Garmin Courses API');
    },

    verifyWebhook: (rawBody, signature) => verifyWebhook(rawBody, signature, env.GARMIN_WEBHOOK_SECRET),
    signatureHeader: SIGNATURE_HEADER,
  };
}

module.exports = { createBusinessProvider, verifyWebhook, SIGNATURE_HEADER };
