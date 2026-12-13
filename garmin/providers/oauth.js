// garmin/providers/oauth.js — OAuth2 authorization code + PKCE (S256) for the business provider.
//
// No cookies: the frontend and backend are cross-site and auth is a Bearer token. Flow:
//   1. POST /api/garmin/business/authorize (Bearer) → begin(): a random `state` + PKCE verifier are
//      stored server-side (store.saveOAuthState: state hashed, verifier encrypted, bound to the
//      user, 10-minute expiry) and the Garmin authorize URL is returned.
//   2. Garmin redirects the browser to the frontend route /running/devices/callback?code&state.
//   3. That page POSTs { code, state } to /api/garmin/business/callback (Bearer) → verify():
//      the state row is consumed atomically (single use) only if it belongs to the same user and
//      hasn't expired, which yields the verifier for the token exchange.

const crypto = require('crypto');

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const CODE_RE = /^[\x21-\x7e]{1,2048}$/;
const STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;

function createOAuth({ store, provider = 'business' }) {
  // → { state, codeVerifier, codeChallenge }
  async function begin(userId) {
    const state = b64url(crypto.randomBytes(32));
    const codeVerifier = b64url(crypto.randomBytes(48));
    const codeChallenge = b64url(crypto.createHash('sha256').update(codeVerifier).digest());
    await store.saveOAuthState(userId, provider, state, codeVerifier);
    return { state, codeVerifier, codeChallenge };
  }

  // body = { code, state } → { ok: true, code, codeVerifier } | { ok: false }
  async function verify(userId, body) {
    const code = body?.code, state = body?.state;
    if (typeof state !== 'string' || !STATE_RE.test(state)) return { ok: false };
    if (typeof code !== 'string' || !CODE_RE.test(code)) return { ok: false };
    const codeVerifier = await store.takeOAuthState(userId, provider, state);
    return codeVerifier ? { ok: true, code, codeVerifier } : { ok: false };
  }

  return { begin, verify };
}

module.exports = { createOAuth };
