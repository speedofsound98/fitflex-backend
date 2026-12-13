// garmin/providers/common.js — errors, the provider contract, and the only HTTP client
// providers may use.
//
// SSRF rules enforced here:
//   - requests go only to origins in the hard-coded allow-list passed by the provider;
//   - the path is built by our code from constants + validated ids (never a URL from a
//     request or an API response) and must stay on that origin after URL resolution;
//   - redirects are refused, bodies are size-capped, every call has a timeout.

class NotImplemented extends Error {
  constructor(what) { super(`${what} is not implemented yet`); this.code = 'NOT_IMPLEMENTED'; }
}

// `message` is always one of the fixed strings below: safe to store in last_error and show the user.
const MESSAGES = {
  KEY_EXPIRED: 'Your Garmin API key has expired. Create a new key in Garmin Connect and reconnect.',
  KEY_REJECTED: 'Garmin rejected the API key. Check it, or create a new key and reconnect.',
  RATE_LIMITED: 'Garmin is rate-limiting requests. Sync will retry later.',
  UPSTREAM: 'Garmin could not be reached. Sync will retry later.',
  NOT_CONFIGURED: 'Garmin sync is not fully set up on this server yet.',
  BAD_RESPONSE: 'Garmin sent a response we could not read.',
  RECONNECT: 'Please reconnect your Garmin account.',
};

class ProviderError extends Error {
  constructor(code, status) {
    super(MESSAGES[code] || MESSAGES.UPSTREAM);
    this.code = MESSAGES[code] ? code : 'UPSTREAM';
    this.status = status;
  }
}

// Every provider must expose exactly this surface (contract-tested in test/garmin.test.js).
const CAPABILITY_KEYS = ['pull', 'push', 'courses', 'history'];
const REQUIRED_METHODS = ['connectInit', 'connectComplete', 'disconnect', 'fetchActivities', 'fetchDailies'];
const OPTIONAL_METHODS = ['handleWebhook', 'pushCourse'];

function assertProvider(p) {
  if (!p || typeof p.kind !== 'string') throw new TypeError('provider.kind is required');
  for (const k of CAPABILITY_KEYS) {
    if (typeof p.capabilities?.[k] !== 'boolean') throw new TypeError(`${p.kind}: capabilities.${k} must be boolean`);
  }
  for (const m of REQUIRED_METHODS) if (typeof p[m] !== 'function') throw new TypeError(`${p.kind}: ${m}() is required`);
  for (const m of OPTIONAL_METHODS) if (p[m] !== undefined && typeof p[m] !== 'function') throw new TypeError(`${p.kind}: ${m} must be a function`);
  if (p.capabilities.courses && typeof p.pushCourse !== 'function') throw new TypeError(`${p.kind}: courses needs pushCourse()`);
  return p;
}

const SAFE_PATH = /^\/[A-Za-z0-9\-._~/]*$/;
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readCapped(res, maxBytes) {
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) throw new ProviderError('BAD_RESPONSE', res.status);
  if (!res.body) return Buffer.alloc(0);
  const chunks = [];
  let n = 0;
  for await (const c of res.body) {
    n += c.length;
    if (n > maxBytes) throw new ProviderError('BAD_RESPONSE', res.status);
    chunks.push(Buffer.from(c));
  }
  return Buffer.concat(chunks);
}

// createHttp({ origins: ['https://host'] }) → request(origin, path, opts)
function createHttp({ origins, fetch = globalThis.fetch, sleep = defaultSleep, timeoutMs = 20000,
  maxRetries = 4, baseDelayMs = 1000 }) {
  const allowed = new Set(origins);

  async function request(origin, pathname, { method = 'GET', headers = {}, query, body,
    maxBytes = 5 * 1024 * 1024, as = 'json' } = {}) {
    if (!allowed.has(origin)) throw new Error('Refusing to call an origin that is not allow-listed');
    if (typeof pathname !== 'string' || !SAFE_PATH.test(pathname) || pathname.includes('..')) {
      throw new Error('Refusing to call an unsafe path');
    }
    const url = new URL(pathname, origin);
    if (url.origin !== origin) throw new Error('Refusing to leave the allow-listed origin');
    if (query) for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));

    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(url, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      } catch {
        if (attempt < maxRetries) { await sleep(baseDelayMs * 2 ** attempt); continue; }
        throw new ProviderError('UPSTREAM');
      }
      if (res.status === 429 || res.status === 503) {
        if (attempt < maxRetries) {
          const ra = Number(res.headers.get('retry-after'));
          const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60000) : baseDelayMs * 2 ** attempt;
          await sleep(wait);
          continue;
        }
        throw new ProviderError(res.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM', res.status);
      }
      if (!res.ok) return { status: res.status, ok: false };
      const buf = await readCapped(res, maxBytes);
      if (as === 'buffer') return { status: res.status, ok: true, data: buf };
      try {
        return { status: res.status, ok: true, data: buf.length ? JSON.parse(buf.toString('utf8')) : null };
      } catch {
        throw new ProviderError('BAD_RESPONSE', res.status);
      }
    }
  }

  return { request };
}

module.exports = {
  NotImplemented, ProviderError, MESSAGES, createHttp, assertProvider,
  CAPABILITY_KEYS, REQUIRED_METHODS, OPTIONAL_METHODS,
};
