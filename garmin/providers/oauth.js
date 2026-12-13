// garmin/providers/oauth.js — OAuth2 authorization-code + PKCE helpers for the business provider.
//
// The `state` and PKCE verifier are sealed (AES-256-GCM, store.js cipher) into a short-lived,
// httpOnly cookie that is also bound to the logged-in user id. The callback is accepted only when
// the cookie decrypts, belongs to the same user, has not expired, and its state matches the
// `state` query parameter (constant-time compare). The cookie is single-use.

const crypto = require('crypto');

const COOKIE = 'garmin_oauth';
const COOKIE_PATH = '/api/garmin/business';
const TTL_MS = 10 * 60 * 1000;
const AAD = 'garmin:oauth-state';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function cookieOptions(env) {
  return {
    httpOnly: true,
    secure: env.NODE_ENV === 'production',
    sameSite: 'lax', // the callback is a top-level GET redirect from Garmin
    path: COOKIE_PATH,
    maxAge: TTL_MS,
  };
}

function createOAuth({ cipher, env = process.env, now = () => Date.now() }) {
  // → { state, codeVerifier, codeChallenge, cookie: { name, value, options } }
  function begin(userId) {
    const state = b64url(crypto.randomBytes(32));
    const codeVerifier = b64url(crypto.randomBytes(48));
    const codeChallenge = b64url(crypto.createHash('sha256').update(codeVerifier).digest());
    const sealed = cipher.encrypt(JSON.stringify({ uid: userId, state, v: codeVerifier, exp: now() + TTL_MS }), AAD);
    return { state, codeVerifier, codeChallenge, cookie: { name: COOKIE, value: b64url(sealed), options: cookieOptions(env) } };
  }

  // → { ok: true, codeVerifier, code } | { ok: false }
  function verifyCallback(req) {
    const raw = req.cookies?.[COOKIE];
    const qState = req.query?.state;
    const code = req.query?.code;
    if (typeof raw !== 'string' || !raw || typeof qState !== 'string' || !qState) return { ok: false };
    let st;
    try {
      st = JSON.parse(cipher.decrypt(Buffer.from(raw, 'base64url'), AAD));
    } catch {
      return { ok: false };
    }
    if (!st || st.uid !== req.user?.id || typeof st.state !== 'string' || !(st.exp > now())) return { ok: false };
    const a = Buffer.from(st.state), b = Buffer.from(qState);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false };
    if (typeof code !== 'string' || !code || code.length > 2048) return { ok: false };
    return { ok: true, codeVerifier: st.v, code };
  }

  function clearCookie(res) {
    res.clearCookie(COOKIE, { ...cookieOptions(env), maxAge: undefined });
  }

  return { begin, verifyCallback, clearCookie };
}

module.exports = { createOAuth, COOKIE, COOKIE_PATH };
