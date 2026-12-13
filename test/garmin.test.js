// Tests for garmin/** — encryption, file import, ingest/dedupe, providers, sync, business stub.
// Same throwaway-DB setup as running.test.js. No real network: every provider HTTP call goes
// through an injected fetch mock, and a fetch that isn't mocked fails the test.

const ADMIN_URL = process.env.TEST_PG_ADMIN_URL || 'postgresql://localhost:5432/postgres';
const TEST_DB = 'fitflex_test';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || `postgresql://localhost:5432/${TEST_DB}`;
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.STRIPE_SECRET_KEY = 'sk_test_dummy_not_used_for_network';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret';
process.env.RESEND_API_KEY = '';
process.env.TWILIO_ACCOUNT_SID = '';
process.env.TWILIO_AUTH_TOKEN = '';
process.env.CLOUDINARY_CLOUD_NAME = '';

const { test, before, after, beforeEach, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const express = require('express');

const { registerGarmin } = require('../garmin');
const store = require('../garmin/store');
const fit = require('../garmin/fit');
const { ingestActivities } = require('../garmin/ingest');
const { createPersonalProvider, ORIGIN, TOKEN_PATH } = require('../garmin/providers/personal');
const { createBusinessProvider, verifyWebhook } = require('../garmin/providers/business');
const common = require('../garmin/providers/common');

let pool;
const query = (sql, params) => pool.query(sql, params);
// One pooled connection per transaction, like server.js withTransaction().
const withTransaction = async (fn) => {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
};
const db = { query, withTransaction };

before(async () => {
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();

  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await db.query(fs.readFileSync(path.join(__dirname, '..', 'schema', 'fitflex_schema.sql'), 'utf8'));
  await db.end();

  const origErr = console.error;
  console.error = () => {};
  let schemaReady, runningReady;
  ({ pool, schemaReady, runningReady } = require('../server'));
  await schemaReady;
  await runningReady;
  await new Promise(r => setTimeout(r, 300));
  console.error = origErr;

  // The run_activities migration A1 applies in running.js (exported from store.js so it's the same SQL).
  for (const sql of store.RUNNING_MIGRATION) await pool.query(sql);
  for (const sql of store.SCHEMA) await pool.query(sql);
});

after(async () => { await pool?.end(); });

beforeEach(async () => {
  await pool.query('TRUNCATE garmin_daily, garmin_connections, run_activities, run_routes, users, studios RESTART IDENTITY CASCADE');
});

// ---------- helpers ----------

const ENC_KEY = crypto.randomBytes(32).toString('base64');
const API_KEY = 'gpak_' + 'S3cr3tK3y'.repeat(6); // looks like a real key; must never leak
// eslint-disable-next-line security/detect-non-literal-fs-filename -- test-only, literal fixture names
const fixture = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', n));

const tokenFor = (id, role) => jwt.sign({ id, role, email: `${role}${id}@test.dev` }, process.env.JWT_SECRET);
const auth = (id, role = 'user') => ({ Authorization: `Bearer ${tokenFor(id, role)}` });

function requireAuth(req, res, next) {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) return res.status(401).json({ error: 'Not authenticated' });
  try { req.user = jwt.verify(h.slice(7), process.env.JWT_SECRET); next(); } catch { res.status(401).json({ error: 'Session expired' }); }
}

async function makeUser() {
  const r = await pool.query(`INSERT INTO users (name, email, password) VALUES ($1,$2,'x') RETURNING id`,
    [`u${Math.random()}`, `u${Math.random()}@test.dev`]);
  return r.rows[0].id;
}

// A fetch mock: `routes` maps "METHOD path" → handler(url, init) returning a Response.
// Anything not mapped throws, so an accidental real call can't slip through.
function mockFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    const key = `${init.method || 'GET'} ${u.pathname}`;
    calls.push({ url: u.toString(), init, key });
    const h = routes[key];
    if (!h) throw new Error(`unmocked fetch: ${key}`);
    return h(u, init, calls.filter(c => c.key === key).length);
  };
  fn.calls = calls;
  return fn;
}
const json = (status, body, headers = {}) =>
  new Response(body == null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const tokenOk = () => json(200, { access_token: 'tok_' + crypto.randomBytes(8).toString('hex'), expires_in: 86400 });

// Captures console output so tests can assert the key never appears there.
function captureConsole() {
  const lines = [];
  const orig = {};
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
    orig[k] = console[k];
    console[k] = (...a) => lines.push(a.map(String).join(' '));
  }
  return { lines, restore: () => Object.assign(console, orig) };
}

function makeApp({ env = {}, fetch = mockFetch({}), providers, logger, importDeadlineMs } = {}) {
  const app = express();
  const big = express.json({ limit: '1mb' }), small = express.json();
  app.use((req, res, next) => (req.path === '/api/garmin/business/webhook' ? next()
    : (req.path.startsWith('/api/running/') ? big : small)(req, res, next)));
  const ready = registerGarmin(app, {
    query, withTransaction, requireAuth, FORBIDDEN: { error: 'Forbidden' },
    env: { NODE_ENV: 'test', ...env }, fetch, sleep: async () => {}, providers, logger, importDeadlineMs,
  });
  return { app, ready, internals: ready.internals };
}

const personalEnv = (uid, extra = {}) => ({
  GARMIN_PERSONAL_ENABLED: 'true', GARMIN_PERSONAL_ALLOWED_USER_IDS: String(uid), GARMIN_ENC_KEY: ENC_KEY, ...extra,
});

async function runs(uid) {
  return (await pool.query(`SELECT * FROM run_activities WHERE user_id=$1 ORDER BY started_at`, [uid])).rows;
}

// ======================= encryption =======================

describe('store encryption', () => {
  const keyring = store.loadKeyring({ GARMIN_ENC_KEY: ENC_KEY });
  const c = store.makeCipher(keyring);

  test('round-trips, with a fresh IV each time', () => {
    const a = c.encrypt(API_KEY, '1:personal:secret');
    const b = c.encrypt(API_KEY, '1:personal:secret');
    assert.equal(c.decrypt(a, '1:personal:secret'), API_KEY);
    assert.notDeepEqual(a, b);
    assert.equal(a[0], 1, 'leading key-version byte');
    assert.ok(!a.includes(Buffer.from(API_KEY)), 'plaintext not in ciphertext');
  });

  test('a tampered ciphertext is rejected', () => {
    const blob = c.encrypt(API_KEY, 'aad');
    for (const i of [5, 20, blob.length - 1]) {
      const t = Buffer.from(blob); t[i] ^= 0x01;
      assert.throws(() => c.decrypt(t, 'aad'), store.DecryptError);
    }
    assert.throws(() => c.decrypt(blob.subarray(0, 10), 'aad'), store.DecryptError);
  });

  test('a value moved to another row or column is rejected (AAD binding)', () => {
    const blob = c.encrypt(API_KEY, '1:personal:secret');
    assert.throws(() => c.decrypt(blob, '2:personal:secret'), store.DecryptError);
    assert.throws(() => c.decrypt(blob, '1:personal:access'), store.DecryptError);
  });

  test('an unknown key version is rejected; the previous key still decrypts after rotation', () => {
    const blob = c.encrypt(API_KEY, 'aad');
    const wrong = Buffer.from(blob); wrong[0] = 9;
    assert.throws(() => c.decrypt(wrong, 'aad'), /unknown key version/);

    const newKey = crypto.randomBytes(32).toString('base64');
    const rotated = store.makeCipher(store.loadKeyring({
      GARMIN_ENC_KEY: newKey, GARMIN_ENC_KEY_VERSION: '2', GARMIN_ENC_KEY_PREV: ENC_KEY, GARMIN_ENC_KEY_PREV_VERSION: '1',
    }));
    assert.equal(rotated.decrypt(blob, 'aad'), API_KEY);
    assert.equal(rotated.encrypt('x', 'aad')[0], 2);
  });

  test('a missing or malformed key turns encryption off', () => {
    assert.equal(store.loadKeyring({}), null);
    assert.equal(store.loadKeyring({ GARMIN_ENC_KEY: Buffer.alloc(16).toString('base64') }), null);
    assert.throws(() => store.makeCipher(null).encrypt('x', 'a'), store.CryptoUnavailable);
  });
});

// ======================= feature flags / fail closed =======================

describe('flags and access', () => {
  test('GARMIN_ENC_KEY missing → Garmin routes return 503 (fail closed); file import still works', async () => {
    const u = await makeUser();
    const log = captureConsole();
    const { app } = makeApp({ env: personalEnv(u, { GARMIN_ENC_KEY: '' }) });
    log.restore();
    assert.equal((await request(app).get('/api/garmin/status').set(auth(u))).status, 503);
    assert.equal((await request(app).post('/api/garmin/personal/connect').set(auth(u)).send({ apiKey: API_KEY })).status, 503);
    assert.equal((await request(app).delete('/api/garmin/personal/connect').set(auth(u))).status, 503);
    assert.equal((await request(app).post('/api/garmin/sync').set(auth(u))).status, 503);
    const imp = await request(app).post('/api/running/import').set(auth(u)).attach('file', fixture('run.gpx'), 'run.gpx');
    assert.equal(imp.status, 200);
  });

  test('a user not on the allow-list gets 404 from the personal routes', async () => {
    const owner = await makeUser(), other = await makeUser();
    const { app } = makeApp({ env: personalEnv(owner) });
    assert.equal((await request(app).post('/api/garmin/personal/connect').set(auth(other)).send({ apiKey: API_KEY })).status, 404);
    assert.equal((await request(app).delete('/api/garmin/personal/connect').set(auth(other))).status, 404);
    assert.equal((await request(app).post('/api/garmin/sync').set(auth(other))).status, 404);
    assert.deepEqual((await request(app).get('/api/garmin/status').set(auth(other))).body, { providers: [] });
  });

  test('personal provider off → 404 even for the owner', async () => {
    const u = await makeUser();
    const { app } = makeApp({ env: { GARMIN_PERSONAL_ALLOWED_USER_IDS: String(u), GARMIN_ENC_KEY: ENC_KEY } });
    assert.equal((await request(app).post('/api/garmin/personal/connect').set(auth(u)).send({ apiKey: API_KEY })).status, 404);
  });

  test('studios get 403, anonymous callers 401', async () => {
    const u = await makeUser();
    const { app } = makeApp({ env: personalEnv(u) });
    for (const [m, p] of [['get', '/api/garmin/status'], ['post', '/api/garmin/sync'], ['post', '/api/running/import'],
      ['get', '/api/running/routes/1/export.gpx'], ['post', '/api/garmin/personal/connect']]) {
      assert.equal((await request(app)[m](p)).status, 401, `${m} ${p}`);
      assert.equal((await request(app)[m](p).set(auth(u, 'studio'))).status, 403, `${m} ${p}`);
    }
  });
});

// ======================= personal connect =======================

describe('personal provider: connect', () => {
  test('connect checks the key, stores it encrypted, and never echoes it anywhere', async () => {
    const u = await makeUser();
    const fetch = mockFetch({ [`POST ${TOKEN_PATH}`]: () => tokenOk() });
    const log = captureConsole();
    try {
      const { app } = makeApp({ env: personalEnv(u), fetch });
      const expiresAt = new Date(Date.now() + 90 * 864e5).toISOString();
      const res = await request(app).post('/api/garmin/personal/connect').set(auth(u)).send({ apiKey: API_KEY, expiresAt });
      assert.equal(res.status, 201);
      assert.ok(!res.text.includes(API_KEY));

      // The exchange went to the hard-coded host with the documented header.
      assert.equal(fetch.calls.length, 1);
      assert.equal(new URL(fetch.calls[0].url).origin, ORIGIN);
      assert.equal(fetch.calls[0].init.headers.Authorization, `ApiKey ${API_KEY}`);
      assert.equal(fetch.calls[0].init.redirect, 'error');

      const st = await request(app).get('/api/garmin/status').set(auth(u));
      assert.equal(st.status, 200);
      assert.ok(!st.text.includes(API_KEY));
      const p = st.body.providers[0];
      assert.equal(p.kind, 'personal');
      assert.equal(p.connected, true);
      assert.equal(p.connectMethod, 'api_key');
      assert.deepEqual(p.capabilities, { pull: true, push: false, courses: false, history: true });
      assert.equal(new Date(p.expiresAt).toISOString(), expiresAt);
      assert.deepEqual(Object.keys(p).sort(), ['capabilities', 'connectMethod', 'connected', 'expiresAt', 'kind', 'lastError', 'lastSyncAt', 'syncing']);

      const row = (await pool.query(`SELECT * FROM garmin_connections WHERE user_id=$1`, [u])).rows[0];
      assert.ok(!JSON.stringify(row).includes(API_KEY));
      assert.ok(!row.secret_enc.includes(Buffer.from(API_KEY)));
      assert.ok(row.access_enc && row.access_expires_at);
    } finally {
      log.restore();
    }
    assert.ok(!log.lines.join('\n').includes(API_KEY), 'key appeared in console output');
  });

  test('a rejected key → 400 with a fixed message; nothing stored, nothing leaked', async () => {
    const u = await makeUser();
    const fetch = mockFetch({ [`POST ${TOKEN_PATH}`]: () => json(401, { error: `bad key ${API_KEY}` }) });
    const log = captureConsole();
    let res;
    try {
      const { app } = makeApp({ env: personalEnv(u), fetch });
      res = await request(app).post('/api/garmin/personal/connect').set(auth(u)).send({ apiKey: API_KEY });
    } finally { log.restore(); }
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'KEY_REJECTED');
    assert.ok(!res.text.includes(API_KEY));
    assert.ok(!log.lines.join('\n').includes(API_KEY));
    assert.equal((await pool.query(`SELECT count(*)::int n FROM garmin_connections`)).rows[0].n, 0);
  });

  test('malformed keys and expiry dates are refused before any network call', async () => {
    const u = await makeUser();
    const fetch = mockFetch({});
    const { app } = makeApp({ env: personalEnv(u), fetch });
    for (const body of [{}, { apiKey: 'short' }, { apiKey: 'has spaces in the key  1234567890' }, { apiKey: ['x'] },
      { apiKey: API_KEY, expiresAt: '2001-01-01' }, { apiKey: API_KEY, expiresAt: 'nope' }]) {
      const res = await request(app).post('/api/garmin/personal/connect').set(auth(u)).send(body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.equal(fetch.calls.length, 0);
  });

  test('disconnect removes the stored credentials', async () => {
    const u = await makeUser();
    const { app } = makeApp({ env: personalEnv(u), fetch: mockFetch({ [`POST ${TOKEN_PATH}`]: () => tokenOk() }) });
    await request(app).post('/api/garmin/personal/connect').set(auth(u)).send({ apiKey: API_KEY }).expect(201);
    await request(app).delete('/api/garmin/personal/connect').set(auth(u)).expect(200);
    assert.equal((await pool.query(`SELECT count(*)::int n FROM garmin_connections`)).rows[0].n, 0);
    assert.equal((await request(app).delete('/api/garmin/personal/connect').set(auth(u))).status, 404);
  });
});

// ======================= personal tokens / errors =======================

describe('personal provider: tokens', () => {
  const cipher = store.makeCipher(store.loadKeyring({ GARMIN_ENC_KEY: ENC_KEY }));

  async function connected(u, { accessExpiresAt = new Date(Date.now() + 3600e3), secretExpiresAt = null } = {}) {
    const s = store.createStore({ query, cipher });
    await s.saveConnection(u, 'personal', { secret: API_KEY, secretExpiresAt, access: 'tok_old', accessExpiresAt });
    return { s, conn: await s.getConnection(u, 'personal') };
  }

  test('a token with > 5 min left is reused; one with less is replaced', async () => {
    const u = await makeUser();
    const fetch = mockFetch({ [`POST ${TOKEN_PATH}`]: () => json(200, { access_token: 'tok_new', expires_in: 86400 }) });
    const { s, conn } = await connected(u);
    const p = createPersonalProvider({ store: s, fetch, sleep: async () => {} });
    assert.equal(await p._test.getToken(conn), 'tok_old');
    assert.equal(fetch.calls.length, 0);

    const { conn: c2 } = await connected(u, { accessExpiresAt: new Date(Date.now() + 4 * 60e3) });
    assert.equal(await p._test.getToken(c2), 'tok_new');
    assert.equal(fetch.calls.length, 1);
    assert.equal(s.readAccess(await s.getConnection(u, 'personal')), 'tok_new');
  });

  test('429 is retried with backoff (Retry-After honoured)', async () => {
    const u = await makeUser();
    const waits = [];
    const fetch = mockFetch({
      [`POST ${TOKEN_PATH}`]: (_u, _i, n) => (n <= 2 ? json(429, null, n === 1 ? { 'retry-after': '3' } : {}) : tokenOk()),
    });
    const { s, conn } = await connected(u, { accessExpiresAt: new Date(0) });
    const p = createPersonalProvider({ store: s, fetch, sleep: async (ms) => { waits.push(ms); } });
    assert.match(await p._test.getToken(conn), /^tok_/);
    assert.equal(fetch.calls.length, 3);
    assert.deepEqual(waits, [3000, 2000]);
  });

  test('429 that never clears → RATE_LIMITED after a bounded number of tries', async () => {
    const u = await makeUser();
    const fetch = mockFetch({ [`POST ${TOKEN_PATH}`]: () => json(429, null) });
    const { s, conn } = await connected(u, { accessExpiresAt: new Date(0) });
    const p = createPersonalProvider({ store: s, fetch, sleep: async () => {} });
    await assert.rejects(p._test.getToken(conn), (e) => e.code === 'RATE_LIMITED');
    assert.equal(fetch.calls.length, 5);
  });

  test('an expired key is reported in last_error (by date, and when Garmin refuses it)', async () => {
    const u = await makeUser();
    const fetch = mockFetch({ [`POST ${TOKEN_PATH}`]: () => json(401, null) });
    const { app } = makeApp({ env: personalEnv(u), fetch, logger: { error() {} } });

    // 1. Garmin refuses a key that used to work.
    await connected(u, { accessExpiresAt: new Date(0) });
    let res = await request(app).post('/api/garmin/sync').set(auth(u));
    assert.equal(res.status, 200);
    assert.equal(res.body.results[0].error, 'KEY_EXPIRED');
    let st = (await request(app).get('/api/garmin/status').set(auth(u))).body.providers[0];
    assert.equal(st.lastError, common.MESSAGES.KEY_EXPIRED);

    // 2. The expiry date the user gave has passed: no network call at all.
    await connected(u, { secretExpiresAt: new Date(Date.now() - 1000) });
    const before = fetch.calls.length;
    res = await request(app).post('/api/garmin/sync').set(auth(u));
    assert.equal(res.body.results[0].error, 'KEY_EXPIRED');
    assert.equal(fetch.calls.length, before);
    st = (await request(app).get('/api/garmin/status').set(auth(u))).body.providers[0];
    assert.equal(st.lastError, common.MESSAGES.KEY_EXPIRED);
  });

  test('the HTTP client refuses foreign origins, unsafe paths and redirects', async () => {
    const http = common.createHttp({ origins: [ORIGIN], fetch: mockFetch({}), sleep: async () => {} });
    await assert.rejects(http.request('https://evil.example', '/x'), /allow-listed/);
    await assert.rejects(http.request(ORIGIN, '//evil.example/x'), /unsafe|leave/);
    await assert.rejects(http.request(ORIGIN, '/a/../../b'), /unsafe/);
    await assert.rejects(http.request(ORIGIN, 'https://evil.example/'), /unsafe/);
  });
});

// ======================= provider contract =======================

for (const [kind, make] of [
  ['personal', () => createPersonalProvider({ store: {}, fetch: mockFetch({}), sleep: async () => {} })],
  ['business', () => createBusinessProvider({ env: {} })],
]) {
  describe(`provider contract: ${kind}`, () => {
    const p = make();

    test('exposes the shared interface', () => {
      assert.doesNotThrow(() => common.assertProvider(p));
      assert.equal(p.kind, kind);
      assert.deepEqual(Object.keys(p.capabilities).sort(), [...common.CAPABILITY_KEYS].sort());
      for (const m of common.REQUIRED_METHODS) assert.equal(typeof p[m], 'function', m);
      for (const m of common.OPTIONAL_METHODS) assert.ok(p[m] === undefined || typeof p[m] === 'function', m);
      assert.ok(Number.isInteger(p.maxRangeDays) && p.maxRangeDays >= 1);
    });

    test('Garmin-facing methods are implemented or throw NotImplemented — nothing else', async () => {
      const conn = { user_id: 1, provider: kind, secret_expires_at: new Date(0) };
      const range = { from: new Date(Date.now() - 864e5), to: new Date() };
      for (const [m, args] of [['fetchActivities', [conn, range]], ['fetchDailies', [conn, range]], ['handleWebhook', [{}]], ['pushCourse', [conn, {}]]]) {
        if (typeof p[m] !== 'function') continue;
        try {
          const out = await p[m](...args);
          assert.ok(Array.isArray(out), `${m} returns an array`);
        } catch (e) {
          if (kind === 'business') assert.ok(e instanceof common.NotImplemented, `${m}: ${e.message}`);
          else assert.ok(e instanceof common.ProviderError, `${m}: ${e.message}`);
        }
      }
    });

    if (kind === 'business') {
      test('every business method is still a stub', async () => {
        for (const m of ['connectInit', 'connectComplete', 'disconnect', 'fetchActivities', 'fetchDailies', 'handleWebhook', 'pushCourse']) {
          await assert.rejects(p[m]({}, {}), common.NotImplemented, m);
        }
      });
    }
  });
}

test('registerGarmin refuses a provider that breaks the contract', async () => {
  const u = await makeUser();
  assert.throws(() => makeApp({ env: personalEnv(u), providers: { personal: { kind: 'personal', capabilities: { pull: true } } } }), TypeError);
});

// ======================= sync =======================

// A provider double with the real interface, returning NormalizedActivity[].
function fakeProvider(activities, dailies = []) {
  const calls = [];
  const isLast = (range) => Date.now() - range.to.getTime() < 60e3;
  return {
    calls,
    kind: 'personal',
    capabilities: { pull: true, push: false, courses: false, history: true },
    maxRangeDays: 7,
    async connectInit() { return { method: 'api_key' }; },
    async connectComplete() { return { connected: true }; },
    async disconnect() { return true; },
    // Serves its data in the last chunk of every sync (the one ending now), for every connection.
    async fetchActivities(_c, range) { calls.push(range); return isLast(range) ? activities : []; },
    async fetchDailies(_c, range) { return isLast(range) ? dailies : []; },
  };
}

const garminRun = (id, over = {}) => ({
  external_id: `garmin:${id}`, provider: 'personal', sport: 'running', started_at: '2026-11-10T06:00:00Z',
  distance_m: 5000, duration_s: 1500, elevation_gain_m: 20, geometry: [[32.08, 34.78], [32.09, 34.78]], raw_ref: null, ...over,
});

describe('sync', () => {
  async function setup(activities, dailies) {
    const u = await makeUser();
    const prov = fakeProvider(activities, dailies);
    const { app, internals } = makeApp({ env: personalEnv(u), providers: { personal: prov } });
    const cipher = store.makeCipher(store.loadKeyring({ GARMIN_ENC_KEY: ENC_KEY }));
    await store.createStore({ query, cipher }).saveConnection(u, 'personal', { secret: API_KEY });
    return { u, app, prov, internals };
  }

  test('repeat sync adds no duplicates; non-running activities are skipped; dailies stored raw', async () => {
    const acts = [
      garminRun(1),
      garminRun(2, { sport: 'trail', started_at: '2026-11-11T06:00:00Z', title: 'Hills' }),
      garminRun(3, { sport: 'cycling', started_at: '2026-11-12T06:00:00Z' }),
      garminRun(4, { sport: 'running', started_at: 'garbage' }),
    ];
    const dailies = [{ date: '2026-11-10', kind: 'dailies', payload: { steps: 12345, x: [1, 2] } }];
    const { u, app, prov } = await setup(acts, dailies);

    const r1 = await request(app).post('/api/garmin/sync').set(auth(u)).expect(200);
    assert.deepEqual(r1.body.results[0], { kind: 'personal', inserted: 2, upgraded: 0, duplicates: 0, skipped: 2, dailies: 1 });
    assert.ok(prov.calls.length >= 5, 'a 30-day first sync is chunked by maxRangeDays');

    const r2 = await request(app).post('/api/garmin/sync').set(auth(u)).expect(200);
    assert.equal(r2.body.results[0].inserted, 0);
    assert.equal(r2.body.results[0].duplicates, 2);

    const rows = await runs(u);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(r => r.source), ['garmin', 'garmin']);
    assert.deepEqual(rows.map(r => r.external_id), ['garmin:1', 'garmin:2']);
    assert.equal(rows[1].title, 'Hills');
    assert.equal(rows[0].title, 'Morning Run');
    const d = (await pool.query(`SELECT * FROM garmin_daily WHERE user_id=$1`, [u])).rows;
    assert.equal(d.length, 1);
    assert.deepEqual(d[0].payload, { steps: 12345, x: [1, 2] });

    const st = (await request(app).get('/api/garmin/status').set(auth(u))).body.providers[0];
    assert.ok(st.lastSyncAt);
    assert.equal(st.lastError, null);
  });

  test('the same activity from file import and from the provider ends up as one row', async () => {
    // run.fit: 2026-11-02T06:00Z, 3002 m. The provider reports it a few seconds and meters off.
    const { u, app } = await setup([garminRun(777, { started_at: '2026-11-02T06:00:20Z', distance_m: 3010, duration_s: 1200 })]);
    const imp = await request(app).post('/api/running/import').set(auth(u)).attach('file', fixture('run.fit'), 'run.fit');
    assert.equal(imp.body.inserted, 1);
    const s = await request(app).post('/api/garmin/sync').set(auth(u)).expect(200);
    assert.equal(s.body.results[0].inserted, 0);
    assert.equal(s.body.results[0].duplicates, 1);
    const rows = await runs(u);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].external_id, 'garmin:777', 'the file row adopts the Garmin id');
    // …so a later re-import of the file is still one row.
    await request(app).post('/api/running/import').set(auth(u)).attach('file', fixture('run.fit'), 'run.fit').expect(200);
    assert.equal((await runs(u)).length, 1);
  });

  test('ingest clamps and rejects untrusted numbers', async () => {
    const u = await makeUser();
    const bad = [
      garminRun('a', { distance_m: 0 }), garminRun('b', { distance_m: 5e9 }), garminRun('c', { duration_s: -1 }),
      garminRun('d', { duration_s: 'NaN' }), garminRun('e', { started_at: new Date(Date.now() + 5 * 864e5).toISOString() }),
      garminRun('f', { started_at: '1980-01-01T00:00:00Z' }), garminRun('../../x'), garminRun("1'; DROP TABLE users;--"),
    ];
    const r = await ingestActivities(db, u, [...bad, garminRun('ok', { elevation_gain_m: 1e9, geometry: [[999, 0], [0, 0]] })]);
    assert.equal(r.inserted, 1);
    assert.equal(r.skipped, bad.length);
    const row = (await runs(u))[0];
    assert.equal(row.elevation_gain_m, null);
    assert.equal(row.geometry, null);
  });

  test('the sync claim is atomic: a second concurrent sync is refused, then released', async () => {
    const { u, app, prov } = await setup([garminRun(1)]);
    let open;
    const gate = new Promise(r => { open = r; });
    const orig = prov.fetchActivities;
    prov.fetchActivities = async (...a) => { await gate; return orig(...a); };
    const first = request(app).post('/api/garmin/sync').set(auth(u)).then(r => r);
    // Wait until the first sync holds the claim.
    for (let i = 0; i < 50; i++) {
      const r = await pool.query(`SELECT sync_started_at FROM garmin_connections WHERE user_id=$1`, [u]);
      if (r.rows[0].sync_started_at) break;
      await new Promise(r2 => setTimeout(r2, 10));
    }
    const st = (await request(app).get('/api/garmin/status').set(auth(u))).body.providers[0];
    assert.equal(st.syncing, true);
    // If the claim were broken the second sync would also block on the gate: time it out instead.
    let second;
    try {
      second = await Promise.race([
        request(app).post('/api/garmin/sync').set(auth(u)),
        new Promise(r => setTimeout(() => r({ status: 'blocked: claim not exclusive' }), 2000)),
      ]);
    } finally {
      open();
    }
    assert.equal(second.status, 409);
    assert.equal((await first).status, 200);
    const after = await pool.query(`SELECT sync_started_at FROM garmin_connections WHERE user_id=$1`, [u]);
    assert.equal(after.rows[0].sync_started_at, null, 'claim released');
  });

  test('a claim older than 10 minutes is taken over; releasing never clears a newer claim', async () => {
    const { u } = await setup([]);
    const s = store.createStore({ query, cipher: store.makeCipher(store.loadKeyring({ GARMIN_ENC_KEY: ENC_KEY })) });
    const a = await s.claimSync(u, 'personal');
    assert.ok(a);
    assert.equal(await s.claimSync(u, 'personal'), null);
    await pool.query(`UPDATE garmin_connections SET sync_started_at = NOW() - interval '11 minutes' WHERE user_id=$1`, [u]);
    const stale = (await pool.query(`SELECT sync_started_at FROM garmin_connections WHERE user_id=$1`, [u])).rows[0].sync_started_at;
    const b = await s.claimSync(u, 'personal');
    assert.ok(b, 'stale claim taken over');
    await s.releaseSync(u, 'personal', stale);               // the crashed sync finally lets go…
    assert.equal(await s.claimSync(u, 'personal'), null);   // …but the new claim still holds
    await s.releaseSync(u, 'personal', b.sync_started_at);
    assert.ok(await s.claimSync(u, 'personal'));
  });

  test('Garmin runs take their title from the activity name', async () => {
    const { u, app } = await setup([garminRun(9, { title: 'Sunday long run with Dana' })]);
    await request(app).post('/api/garmin/sync').set(auth(u)).expect(200);
    assert.equal((await runs(u))[0].title, 'Sunday long run with Dana');
  });

  test('sync is rate-limited to 6 per hour per user', async () => {
    const { u, app } = await setup([]);
    for (let i = 0; i < 6; i++) await request(app).post('/api/garmin/sync').set(auth(u)).expect(200);
    assert.equal((await request(app).post('/api/garmin/sync').set(auth(u))).status, 429);
  });

  test('sync with no connection → 404', async () => {
    const u = await makeUser();
    const { app } = makeApp({ env: personalEnv(u), providers: { personal: fakeProvider([]) } });
    assert.equal((await request(app).post('/api/garmin/sync').set(auth(u))).status, 404);
  });

  test('daily cron job syncs only allow-listed connections', async () => {
    const { u, internals, prov } = await setup([garminRun(1)]);
    const stranger = await makeUser();
    const cipher = store.makeCipher(store.loadKeyring({ GARMIN_ENC_KEY: ENC_KEY }));
    await store.createStore({ query, cipher }).saveConnection(stranger, 'personal', { secret: API_KEY });
    await internals.runDaily();
    assert.equal((await runs(u)).length, 1);
    assert.equal((await runs(stranger)).length, 0);
    assert.ok(prov.calls.length > 0);
  });
});

// ======================= file import =======================

describe('file import', () => {
  const imp = (app, u, file, name = file) => request(app).post('/api/running/import').set(auth(u)).attach('file', fixture(file), name);

  test('FIT, GPX and TCX import as runs with server-computed numbers', async () => {
    const u = await makeUser();
    const { app } = makeApp();
    for (const f of ['run.fit', 'run.gpx', 'run.tcx']) {
      const res = await imp(app, u, f);
      assert.equal(res.status, 200, f);
      assert.equal(res.body.inserted, 1, f);
    }
    const rows = await runs(u);
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map(r => r.source), ['gpx', 'gpx', 'gpx']);
    assert.deepEqual(rows.map(r => [r.distance_m, r.duration_s]), [[3002, 1200], [3002, 1200], [4000, 1500]]);
    assert.equal(rows[1].title, 'Tel Aviv Running');
    assert.equal(rows[0].geometry.length, 21);
  });

  test('re-importing the same file adds nothing', async () => {
    const u = await makeUser();
    const { app } = makeApp();
    await imp(app, u, 'run.gpx').expect(200);
    const again = await imp(app, u, 'run.gpx').expect(200);
    assert.equal(again.body.inserted, 0);
    assert.equal(again.body.duplicates, 1);
  });

  test('non-running activities are skipped', async () => {
    const u = await makeUser();
    const { app } = makeApp();
    const res = await imp(app, u, 'ride.fit').expect(200);
    assert.equal(res.body.inserted, 0);
    assert.equal(res.body.skipped, 1);
  });

  test('a bulk-export zip (with a nested zip) imports every run inside', async () => {
    const u = await makeUser();
    const { app } = makeApp();
    const res = await imp(app, u, 'export.zip').expect(200);
    assert.equal(res.body.files, 2);
    assert.equal(res.body.inserted, 2);
  });

  test('XXE and entity-expansion GPX files are refused, and nothing is read from disk', async () => {
    const u = await makeUser();
    const { app } = makeApp();
    for (const f of ['xxe.gpx', 'laughs.gpx']) {
      const res = await imp(app, u, f);
      assert.equal(res.status, 400, f);
      assert.ok(!res.text.includes('root:'), 'no /etc/passwd content');
    }
    assert.equal((await runs(u)).length, 0);
  });

  test('zips with ../ paths or too many entries are refused', async () => {
    const u = await makeUser();
    const { app } = makeApp();
    const t = await imp(app, u, 'traversal.zip');
    assert.equal(t.status, 400);
    assert.match(t.body.error, /unsafe file path/);
    const m = await imp(app, u, 'many.zip');
    assert.equal(m.status, 413);
    assert.match(m.body.error, /at most 2000/);
    assert.equal((await runs(u)).length, 0);
  });

  test('upload limits: one file, ≤ 10 MB, known extensions only', async () => {
    const u = await makeUser();
    const { app } = makeApp();
    const big = Buffer.alloc(10 * 1024 * 1024 + 1, 0x20);
    assert.equal((await request(app).post('/api/running/import').set(auth(u)).attach('file', big, 'big.gpx')).status, 413);
    assert.equal((await request(app).post('/api/running/import').set(auth(u))
      .attach('file', fixture('run.gpx'), 'a.gpx').attach('file', fixture('run.gpx'), 'b.gpx')).status, 400);
    assert.equal((await request(app).post('/api/running/import').set(auth(u)).attach('file', fixture('run.gpx'), 'run.exe')).status, 400);
    assert.equal((await request(app).post('/api/running/import').set(auth(u)).attach('other', fixture('run.gpx'), 'run.gpx')).status, 400);
    assert.equal((await request(app).post('/api/running/import').set(auth(u))).status, 400);
    assert.equal((await request(app).post('/api/running/import').set(auth(u)).attach('file', Buffer.from('not a fit file'), 'x.fit')).status, 400);
  });

  test('default titles use the tz sent with the upload', async () => {
    // run.tcx starts 07:00Z: Morning in UTC, Evening in Auckland (UTC+13 in November).
    const u = await makeUser();
    const { app } = makeApp();
    await request(app).post('/api/running/import').set(auth(u)).field('tz', 'Pacific/Auckland')
      .attach('file', fixture('run.tcx'), 'run.tcx').expect(200);
    const v = await makeUser();
    await request(app).post('/api/running/import').set(auth(v)).field('tz', 'Not/AZone')
      .attach('file', fixture('run.tcx'), 'run.tcx').expect(200);
    assert.equal((await runs(u))[0].title, 'Evening Run');
    assert.equal((await runs(v))[0].title, 'Morning Run', 'invalid tz falls back to UTC');
  });

  test('batch import: several track files at once, with per-file results', async () => {
    const u = await makeUser();
    const { app } = makeApp();
    const res = await request(app).post('/api/running/import/batch').set(auth(u)).field('tz', 'Asia/Jerusalem')
      .attach('files', fixture('run.fit'), 'a/run.fit').attach('files', fixture('run.gpx'), 'run.gpx')
      .attach('files', fixture('ride.fit'), 'ride.fit').attach('files', Buffer.from('junk'), 'bad.fit')
      .attach('files', fixture('xxe.gpx'), 'xxe.gpx');
    assert.equal(res.status, 200);
    assert.equal(res.body.files, 5);
    assert.equal(res.body.inserted, 2);
    assert.equal(res.body.skipped, 1);
    assert.equal(res.body.failed_files, 2);
    assert.equal(res.body.distance_m, 6004);
    assert.deepEqual(res.body.results.map(r => [r.name, !!r.error]),
      [['run.fit', false], ['run.gpx', false], ['ride.fit', false], ['bad.fit', true], ['xxe.gpx', true]]);
    // Same batch again: all duplicates.
    const again = await request(app).post('/api/running/import/batch').set(auth(u))
      .attach('files', fixture('run.fit'), 'run.fit').attach('files', fixture('run.gpx'), 'run.gpx');
    assert.equal(again.body.inserted, 0);
    assert.equal(again.body.duplicates, 2);
  });

  test('batch import limits: ≤ 50 files, ≤ 10 MB in total, no zips', async () => {
    const u = await makeUser();
    const { app } = makeApp();
    let r = request(app).post('/api/running/import/batch').set(auth(u));
    for (let i = 0; i < 51; i++) r = r.attach('files', fixture('run.gpx'), `r${i}.gpx`);
    assert.equal((await r).status, 400);
    const six = Buffer.alloc(6 * 1024 * 1024, 0x20);
    assert.equal((await request(app).post('/api/running/import/batch').set(auth(u))
      .attach('files', six, 'a.gpx').attach('files', six, 'b.gpx')).status, 413);
    assert.equal((await request(app).post('/api/running/import/batch').set(auth(u))
      .attach('files', fixture('export.zip'), 'export.zip')).status, 400);
    assert.equal((await request(app).post('/api/running/import/batch').set(auth(u))).status, 400);
    assert.equal((await runs(u)).length, 0);
  });

  test('a parse that runs too long is killed by the worker timeout', async () => {
    const parser = fit.createParser({ timeoutMs: 1 });
    const huge = Buffer.from(`<gpx><trk><trkseg>${'<trkpt lat="1" lon="1"/>'.repeat(150000)}</trkseg></trk></gpx>`);
    try {
      await assert.rejects(parser.parse('slow.gpx', huge), (e) => e.code === 'PARSE_TIMEOUT');
      // The parser recovers with a fresh worker.
      const fresh = fit.createParser();
      assert.equal((await fresh.parse('run.gpx', fixture('run.gpx'))).length, 1);
      await fresh.close();
    } finally {
      await parser.close();
    }
  });

  test('parsers cap output at 10k points and normalize sports', async () => {
    const pts = Array.from({ length: 25000 }, (_, i) => `<trkpt lat="${(32 + i * 1e-5).toFixed(5)}" lon="34.78"/>`).join('');
    const acts = fit.parseGpx(Buffer.from(`<gpx><trk><trkseg>${pts}</trkseg></trk></gpx>`));
    assert.equal(acts[0].geometry.length, 10000);
    assert.equal(fit.normalizeSport('running', 'trail'), 'trail');
    assert.equal(fit.normalizeSport('TREADMILL_RUNNING'), 'treadmill');
    assert.equal(fit.normalizeSport('track_running'), 'track');
    assert.equal(fit.normalizeSport('running', 'virtual_activity'), 'virtual_run');
    assert.equal(fit.normalizeSport('street_running'), 'running');
    assert.equal(fit.normalizeSport('cycling'), 'cycling');
    assert.equal(fit.normalizeSport('pruning'), 'pruning');
  });
});

// ======================= GPX export =======================

describe('route export', () => {
  test('owner gets a GPX that round-trips; anyone else gets 404', async () => {
    const a = await makeUser(), b = await makeUser();
    const r = await pool.query(
      `INSERT INTO run_routes (user_id, name, waypoints, geometry, distance_m) VALUES ($1,$2,$3,$3,1112) RETURNING id`,
      [a, 'Park <loop> & "more"', JSON.stringify([[32.08, 34.78], [32.085, 34.78], [32.09, 34.78]])]);
    const id = r.rows[0].id;
    const { app } = makeApp();
    const res = await request(app).get(`/api/running/routes/${id}/export.gpx`).set(auth(a));
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /application\/gpx\+xml/);
    assert.match(res.headers['content-disposition'], /^attachment; filename="Park_loop_more\.gpx"$/);
    const text = res.text ?? res.body.toString();
    assert.ok(text.includes('Park &lt;loop&gt; &amp; &quot;more&quot;'));
    const back = fit.parseGpx(Buffer.from(text));
    assert.equal(back[0].geometry.length, 3);

    assert.equal((await request(app).get(`/api/running/routes/${id}/export.gpx`).set(auth(b))).status, 404);
    for (const bad of ['0', '-1', 'abc', '2147483648', '1.5']) {
      assert.equal((await request(app).get(`/api/running/routes/${bad}/export.gpx`).set(auth(a))).status, 404, bad);
    }
  });
});

// ======================= business stub =======================

describe('business provider (stub)', () => {
  const SECRET = 'whsec_garmin_test';
  const bizEnv = { GARMIN_BUSINESS_ENABLED: 'true', GARMIN_ENC_KEY: ENC_KEY, GARMIN_WEBHOOK_SECRET: SECRET };
  const sign = (raw) => crypto.createHmac('sha256', SECRET).update(raw).digest('hex');

  test('with the business flag off, its routes (incl. the webhook) are 404', async () => {
    const u = await makeUser();
    const { app } = makeApp({ env: personalEnv(u) });
    const raw = '{"activities":[]}';
    assert.equal((await request(app).post('/api/garmin/business/webhook').set('x-garmin-signature', sign(raw))
      .set('content-type', 'application/json').send(raw)).status, 404);
    assert.equal((await request(app).post('/api/garmin/business/authorize').set(auth(u))).status, 404);
    assert.equal((await request(app).post('/api/garmin/business/callback').set(auth(u)).send({ state: 'x', code: 'y' })).status, 404);
  });

  test('webhook: bad or missing signature → 401; valid → 200 fast and queued', async () => {
    const { app, internals } = makeApp({ env: bizEnv, logger: { error() {} } });
    const raw = '{"activities":[{"userId":"g-1"}]}';
    const post = (sig, body = raw) => {
      const r = request(app).post('/api/garmin/business/webhook').set('content-type', 'application/json');
      if (sig !== undefined) r.set('x-garmin-signature', sig);
      return r.send(body);
    };
    assert.equal((await post(undefined)).status, 401);
    assert.equal((await post('00'.repeat(32))).status, 401);
    assert.equal((await post(sign(raw), raw.replace('g-1', 'g-2'))).status, 401);
    assert.equal((await post(sign(raw).toUpperCase().replace(/./, 'Z'))).status, 401);

    const ok = await post(sign(raw));
    assert.equal(ok.status, 200);
    // Queued, then drained in the background (the stub's handleWebhook throws NotImplemented; that's logged, not fatal).
    await new Promise(r => setImmediate(r));
    await new Promise(r => setTimeout(r, 20));
    assert.equal(internals.webhookQueue.length, 0);
  });

  test('verifyWebhook needs a configured secret', () => {
    const raw = Buffer.from('{}');
    assert.equal(verifyWebhook(raw, crypto.createHmac('sha256', 'x').update(raw).digest('hex'), ''), false);
    assert.equal(verifyWebhook(raw, crypto.createHmac('sha256', 'x').update(raw).digest('hex'), 'x'), true);
  });

  test('OAuth callback (POST {code, state}) rejects a missing, mismatched, foreign, expired or reused state', async () => {
    const u = await makeUser(), other = await makeUser();
    const { app, internals } = makeApp({ env: bizEnv });
    const cb = (who, body) => request(app).post('/api/garmin/business/callback').set(auth(who)).send(body);

    const minted = await internals.oauth.begin(u);
    assert.equal(minted.codeChallenge, crypto.createHash('sha256').update(minted.codeVerifier).digest('base64url'));
    // Stored server-side: only a hash of the state, and the verifier encrypted.
    const row = (await pool.query(`SELECT * FROM garmin_oauth_states WHERE user_id=$1`, [u])).rows[0];
    assert.notEqual(row.state_hash, minted.state);
    assert.ok(!row.verifier_enc.includes(Buffer.from(minted.codeVerifier)));

    assert.equal((await cb(u, { code: 'c' })).status, 400);                                  // missing state
    assert.equal((await cb(u, { code: 'c', state: 'x'.repeat(43) })).status, 400);         // mismatched
    assert.equal((await cb(u, { code: 'c', state: ['a'] })).status, 400);                   // wrong type
    assert.equal((await cb(u, { state: minted.state })).status, 400);                       // missing code
    assert.equal((await cb(other, { code: 'c', state: minted.state })).status, 400);        // bound to u
    const ok = await cb(u, { code: 'c', state: minted.state });
    assert.equal(ok.status, 501, 'state verified; the token exchange is still a stub');
    assert.equal((await cb(u, { code: 'c', state: minted.state })).status, 400, 'single use');

    const late = await internals.oauth.begin(u);
    await pool.query(`UPDATE garmin_oauth_states SET expires_at = NOW() - interval '1 second'`);
    assert.equal((await cb(u, { code: 'c', state: late.state })).status, 400, 'expired');

    // Pending sign-ins per user are capped.
    for (let i = 0; i < 8; i++) await internals.oauth.begin(u);
    assert.ok((await pool.query(`SELECT count(*)::int n FROM garmin_oauth_states WHERE user_id=$1`, [u])).rows[0].n <= 5);
  });

  test('authorize and status advertise the redirect flow and business capabilities', async () => {
    const u = await makeUser();
    const { app } = makeApp({ env: bizEnv });
    assert.equal((await request(app).post('/api/garmin/business/authorize').set(auth(u))).status, 501);
    const st = await request(app).get('/api/garmin/status').set(auth(u)).expect(200);
    assert.deepEqual(st.body.providers.map(p => [p.kind, p.connectMethod, p.capabilities.courses]), [['business', 'redirect', true]]);
  });
});

test('an import that runs past its deadline skips the remaining files and says so (no 500, nothing lost silently)', async () => {
  const u = await makeUser();
  const { app, ready } = makeApp({ importDeadlineMs: -1 }); // already expired: every file is skipped
  await ready;
  const res = await request(app).post('/api/running/import/batch').set(auth(u))
    .attach('files', fixture('run.gpx'), 'run.gpx').attach('files', fixture('run.tcx'), 'run.tcx');
  assert.equal(res.status, 200);
  assert.equal(res.body.truncated, true);
  assert.equal(res.body.inserted, 0);
  assert.equal(res.body.failed_files, 2);
  assert.match(res.body.results[0].error, /took too long/);
  assert.equal((await runs(u)).length, 0);
});
