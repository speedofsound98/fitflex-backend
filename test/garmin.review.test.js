// A3's independent security review of A2's Garmin code (feat/garmin), as tests.
// A2's own suite is test/garmin.test.js; this file only covers what that one doesn't.
//
// The Garmin code is loaded from, in order: $GARMIN_ROOT, this repo (once feat/garmin is merged),
// or the A2 worktree at ~/Projects/wt/garmin-backend. If none has garmin/index.js, every test
// here is skipped (so CI on a branch without Garmin stays green).
// Issues are { todo: 'BUG: <file>:<line> ...' } tests; see ~/Projects/wt/REPORT-A3.md.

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
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const express = require('express');

const GARMIN_ROOT = [process.env.GARMIN_ROOT, path.join(__dirname, '..'), path.join(os.homedir(), 'Projects', 'wt', 'garmin-backend')]
  .find((r) => r && fs.existsSync(path.join(r, 'garmin', 'index.js'))); // eslint-disable-line security/detect-non-literal-fs-filename -- test-only: paths are built from GARMIN_ROOT and constants, not from input
const skip = GARMIN_ROOT ? false : 'Garmin code not found (set GARMIN_ROOT or merge feat/garmin)';
// Modules are loaded lazily so a missing Garmin tree skips instead of crashing.
const G = (m) => require(path.join(GARMIN_ROOT, 'garmin', m)); // eslint-disable-line security/detect-non-literal-require -- test-only: paths are built from GARMIN_ROOT and constants, not from input
const dep = (name) => require(require.resolve(name, { paths: [GARMIN_ROOT] })); // eslint-disable-line security/detect-non-literal-require -- test-only: paths are built from GARMIN_ROOT and constants, not from input

let pool, server;
const query = (sql, params) => pool.query(sql, params);

before(async () => {
  if (skip) return;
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
  server = require('../server');
  pool = server.pool;
  await server.schemaReady;
  await server.runningReady;
  await new Promise((r) => setTimeout(r, 300));
  console.error = origErr;
  const store = G('store');
  for (const sql of store.RUNNING_MIGRATION) await pool.query(sql);
  for (const sql of store.SCHEMA) await pool.query(sql);
});

after(async () => { await pool?.end(); });

beforeEach(async () => {
  if (skip) return;
  await pool.query('TRUNCATE garmin_oauth_states, garmin_daily, garmin_connections, run_activities, run_routes, users, studios RESTART IDENTITY CASCADE');
});

// ---------- helpers (same shape as A2's harness) ----------

const ENC_KEY = crypto.randomBytes(32).toString('base64');
const API_KEY = 'gpak_' + 'R3v1ewK3y'.repeat(6);
const TOKEN = 'tok_' + 'Acc3ssT0ken'.repeat(4);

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

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function mockFetch(handler) {
  const fn = async (url, init = {}) => { fn.calls.push({ url: String(url), init }); return handler(new URL(url), init); };
  fn.calls = [];
  return fn;
}
const tokenFetch = () => mockFetch(() => json(200, { access_token: TOKEN, expires_in: 86400 }));

function makeApp({ env = {}, fetch = mockFetch(() => { throw new Error('unexpected fetch'); }), logger, providers } = {}) {
  const app = express();
  const big = express.json({ limit: '1mb' }), small = express.json();
  app.use((req, res, next) => (req.path === '/api/garmin/business/webhook' ? next()
    : (req.path.startsWith('/api/running/') ? big : small)(req, res, next)));
  const ready = G('index').registerGarmin(app, {
    query, requireAuth, FORBIDDEN: { error: 'Forbidden' },
    env: { NODE_ENV: 'test', ...env }, fetch, sleep: async () => {}, logger, providers,
  });
  return { app, ready, internals: ready.internals };
}
const personalEnv = (ids, extra = {}) => ({
  GARMIN_PERSONAL_ENABLED: 'true', GARMIN_PERSONAL_ALLOWED_USER_IDS: String(ids), GARMIN_ENC_KEY: ENC_KEY, ...extra,
});

function captureLogs() {
  const lines = [];
  const orig = {};
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
    orig[k] = console[k];
    console[k] = (...a) => lines.push(a.map((x) => (x && x.stack) || String(x)).join(' '));
  }
  const logger = { error: (...a) => lines.push(a.join(' ')), warn: (...a) => lines.push(a.join(' ')), info: (...a) => lines.push(a.join(' ')), log: (...a) => lines.push(a.join(' ')) };
  return { lines, logger, restore: () => Object.assign(console, orig) };
}

const runs = async (uid) => (await pool.query('SELECT * FROM run_activities WHERE user_id=$1 ORDER BY id', [uid])).rows;

function gpx(n, { t0 = Date.UTC(2026, 0, 1, 6), withTime = true } = {}) {
  let s = '<?xml version="1.0"?><gpx version="1.1"><trk><type>running</type><trkseg>';
  for (let i = 0; i < n; i++) {
    s += `<trkpt lat="${(32 + i * 1e-6).toFixed(6)}" lon="34.78">${withTime ? `<time>${new Date(t0 + i * 1000).toISOString()}</time>` : ''}</trkpt>`;
  }
  return Buffer.from(s + '</trkseg></trk></gpx>');
}
const runGpx = (t0 = Date.UTC(2026, 0, 1, 6)) => {
  // ~3 km over 20 minutes, 21 points
  let s = '<?xml version="1.0"?><gpx version="1.1"><trk><type>running</type><trkseg>';
  for (let i = 0; i <= 20; i++) s += `<trkpt lat="${(32 + i * 0.00135).toFixed(6)}" lon="34.78"><time>${new Date(t0 + i * 60000).toISOString()}</time></trkpt>`;
  return Buffer.from(s + '</trkseg></trk></gpx>');
};

function zip(entries) {
  const yazl = dep('yazl');
  return new Promise((resolve) => {
    const z = new yazl.ZipFile();
    const bufs = [];
    for (const [name, buf, opts] of entries) z.addBuffer(buf, name, opts);
    z.outputStream.on('data', (c) => bufs.push(c)).on('end', () => resolve(Buffer.concat(bufs)));
    z.end();
  });
}

// A file-import activity as fit.js produces it (no external_id), and the same run from a provider.
const fileAct = (extra = {}) => ({ sport: 'running', started_at: '2026-11-01T07:00:00.000Z', distance_m: 5000, duration_s: 1500,
  elevation_gain_m: 10, geometry: null, external_id: null, provider: 'file', raw_ref: null, ...extra });

// ======================= 1. secrets =======================

describe('secrets', { skip }, () => {
  test('the API key and access token never reach a response, header, log line or last_error', async () => {
    const u = await makeUser();
    const cap = captureLogs();
    try {
      // connect → token; then Garmin starts refusing the key → sync → status → disconnect
      let refuse = false;
      const fetch = mockFetch(() => (refuse
        ? json(401, { error: `bad key ${API_KEY}`, echo: TOKEN })
        : json(200, { access_token: TOKEN, expires_in: 86400 })));
      const { app } = makeApp({ env: personalEnv(u), fetch, logger: cap.logger });
      const responses = [];
      const keep = (r) => { responses.push(JSON.stringify(r.headers) + r.text); return r; };
      assert.equal(keep(await request(app).post('/api/garmin/personal/connect').set(auth(u)).send({ apiKey: API_KEY })).status, 201);
      // expire the stored access token so the next sync must re-exchange the key
      await pool.query(`UPDATE garmin_connections SET access_expires_at = NOW() - interval '1 hour'`);
      refuse = true;
      keep(await request(app).post('/api/garmin/sync').set(auth(u)).send({}));
      keep(await request(app).get('/api/garmin/status').set(auth(u)));
      // a connect attempt with a key Garmin echoes back in its error body
      keep(await request(app).post('/api/garmin/personal/connect').set(auth(u)).send({ apiKey: API_KEY + 'x' }));
      keep(await request(app).delete('/api/garmin/personal/connect').set(auth(u)));

      const lastErrors = (await pool.query('SELECT last_error FROM garmin_connections')).rows.map((r) => r.last_error);
      const haystack = [...responses, ...cap.lines, ...lastErrors.map(String)].join('\n');
      for (const secret of [API_KEY, TOKEN, API_KEY.slice(5, 25), TOKEN.slice(4, 24)]) {
        assert.ok(!haystack.includes(secret), `secret fragment leaked: ${secret.slice(0, 8)}…`);
      }
    } finally {
      cap.restore();
    }
  });

  test('at rest: version byte, fresh IV per value, no plaintext in the row', async () => {
    const u = await makeUser();
    const { app } = makeApp({ env: personalEnv(u), fetch: tokenFetch() });
    await request(app).post('/api/garmin/personal/connect').set(auth(u)).send({ apiKey: API_KEY }).expect(201);
    const a = (await pool.query('SELECT * FROM garmin_connections')).rows[0];
    await request(app).post('/api/garmin/personal/connect').set(auth(u)).send({ apiKey: API_KEY }).expect(201);
    const b = (await pool.query('SELECT * FROM garmin_connections')).rows[0];
    for (const blob of [a.secret_enc, a.access_enc]) {
      assert.equal(blob[0], 1, 'key version byte');
      assert.ok(blob.length >= 1 + 12 + 16 + 1);
      assert.ok(!blob.includes(Buffer.from(API_KEY)) && !blob.includes(Buffer.from(TOKEN)), 'plaintext at rest');
    }
    assert.notDeepEqual(a.secret_enc.subarray(1, 13), b.secret_enc.subarray(1, 13), 'IV reused for the same value');
    assert.notDeepEqual(a.secret_enc, a.access_enc);
  });

  test('a ciphertext moved to another user\'s row fails closed: no 500, no leak', async () => {
    const a = await makeUser(), b = await makeUser();
    const { app } = makeApp({ env: personalEnv(`${a},${b}`), fetch: tokenFetch() });
    for (const u of [a, b]) await request(app).post('/api/garmin/personal/connect').set(auth(u)).send({ apiKey: API_KEY + u }).expect(201);
    // b's row now holds a's ciphertexts (an attacker with DB write access, or a botched migration)
    await pool.query(`UPDATE garmin_connections SET secret_enc=(SELECT secret_enc FROM garmin_connections WHERE user_id=$1),
                      access_enc=NULL WHERE user_id=$2`, [a, b]);
    const res = await request(app).post('/api/garmin/sync').set(auth(b)).send({});
    assert.notEqual(res.status, 500);
    assert.ok(!res.text.includes(API_KEY));
    const row = (await pool.query('SELECT last_error FROM garmin_connections WHERE user_id=$1', [b])).rows[0];
    assert.ok(row.last_error && !row.last_error.includes(API_KEY));
  });

  test('a credential that can\'t be decrypted tells the user to reconnect',
    { todo: 'BUG: garmin/sync.js:48 maps DecryptError to UPSTREAM, so last_error says "Garmin could not be reached. Sync will retry later." forever instead of asking the user to reconnect' },
    async () => {
      const u = await makeUser();
      const { app } = makeApp({ env: personalEnv(u), fetch: tokenFetch() });
      await request(app).post('/api/garmin/personal/connect').set(auth(u)).send({ apiKey: API_KEY }).expect(201);
      await pool.query(`UPDATE garmin_connections SET secret_enc = set_byte(secret_enc, 20, get_byte(secret_enc, 20) # 1), access_enc=NULL`);
      await request(app).post('/api/garmin/sync').set(auth(u)).send({});
      const { last_error } = (await pool.query('SELECT last_error FROM garmin_connections')).rows[0];
      assert.match(last_error, /reconnect/i);
    });

  test('malformed JSON carrying the API key is not written to the server log', async () => {
      // Against the real server.js app: body parsing runs before routing, so the path needn't exist yet.
      const { app } = server;
      const cap = captureLogs();
      const prevEnv = app.get('env');
      app.set('env', 'production');
      try {
        // Unquoted values make V8 quote the input in its SyntaxError message; trailing commas don't.
        for (const raw of [`{"apiKey":"${API_KEY}",}`, `{"apiKey": ${API_KEY}}`, `{"apiKey":"${API_KEY}"`, `${API_KEY}`, `{apiKey:"${API_KEY}"}`]) {
          const res = await request(app).post('/api/garmin/personal/connect').set(auth(1))
            .set('Content-Type', 'application/json').send(raw);
          assert.equal(res.status, 400, raw.slice(0, 20));
          assert.ok(!res.text.includes('R3v1ewK3y'), `key echoed in the response for ${raw.slice(0, 12)}`);
        }
        const log = cap.lines.join('\n');
        assert.match(log, /SyntaxError|not valid JSON|JSON/, 'the production error log path was not exercised');
        assert.ok(!log.includes('R3v1ewK3y'), 'key fragment in the server log');
      } finally {
        app.set('env', prevEnv);
        cap.restore();
      }
    });

  test('bad GARMIN_ENC_KEY settings fail closed (503), never fall back to plaintext', async () => {
    const u = await makeUser();
    const bad = [
      { GARMIN_ENC_KEY: crypto.randomBytes(31).toString('base64') },
      { GARMIN_ENC_KEY: crypto.randomBytes(33).toString('base64') },
      { GARMIN_ENC_KEY: 'not base64 at all!!' },
      { GARMIN_ENC_KEY: ENC_KEY, GARMIN_ENC_KEY_VERSION: '0' },
      { GARMIN_ENC_KEY: ENC_KEY, GARMIN_ENC_KEY_VERSION: '256' },
      { GARMIN_ENC_KEY: ENC_KEY, GARMIN_ENC_KEY_VERSION: 'two' },
    ];
    for (const env of bad) {
      const cap = captureLogs();
      let app;
      try { ({ app } = makeApp({ env: { ...personalEnv(u), ...env }, fetch: tokenFetch(), logger: cap.logger })); } finally { cap.restore(); }
      const res = await request(app).post('/api/garmin/personal/connect').set(auth(u)).send({ apiKey: API_KEY });
      assert.equal(res.status, 503, JSON.stringify(env));
      assert.equal((await request(app).post('/api/garmin/sync').set(auth(u)).send({})).status, 503);
      assert.equal((await request(app).get('/api/garmin/status').set(auth(u))).status, 503);
    }
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM garmin_connections')).rows[0].n, 0);
  });
});

// ======================= 2. allow-list and roles =======================

describe('allow-list and roles', { skip }, () => {
  test('a user removed from the allow-list keeps no access: personal routes, sync and cron all refuse', async () => {
    const owner = await makeUser(), other = await makeUser();
    // other connects while allow-listed…
    const fetch = tokenFetch();
    const first = makeApp({ env: personalEnv(`${owner},${other}`), fetch });
    await request(first.app).post('/api/garmin/personal/connect').set(auth(other)).send({ apiKey: API_KEY }).expect(201);
    // …then is removed from it (server restarted with a new env)
    const sync = mockFetch(() => { throw new Error('should not be called'); });
    const { app, internals } = makeApp({ env: personalEnv(owner), fetch: sync });
    assert.equal((await request(app).post('/api/garmin/personal/connect').set(auth(other)).send({ apiKey: API_KEY })).status, 404);
    assert.equal((await request(app).delete('/api/garmin/personal/connect').set(auth(other))).status, 404);
    assert.equal((await request(app).post('/api/garmin/sync').set(auth(other)).send({})).status, 404);
    assert.equal((await request(app).post('/api/garmin/sync').set(auth(other)).send({ provider: 'personal' })).status, 404);
    assert.deepEqual((await request(app).get('/api/garmin/status').set(auth(other))).body, { providers: [] });
    await internals.runDaily();
    assert.equal(sync.calls.length, 0, 'cron called Garmin for a user off the allow-list');
    // the row still exists (they can be re-allowed), but nothing was synced
    assert.equal((await pool.query('SELECT last_sync_at FROM garmin_connections WHERE user_id=$1', [other])).rows[0].last_sync_at, null);
  });

  test('allow-list parsing ignores junk and never widens access', async () => {
    const u5 = await makeUser();
    for (const list of [` ${u5} , abc, ${u5}.5, -1, 0, , *`, `${u5}`]) {
      const { app } = makeApp({ env: personalEnv(list), fetch: tokenFetch() });
      const other = await makeUser();
      assert.equal((await request(app).post('/api/garmin/personal/connect').set(auth(u5)).send({ apiKey: API_KEY })).status, 201, list);
      assert.equal((await request(app).post('/api/garmin/personal/connect').set(auth(other)).send({ apiKey: API_KEY })).status, 404, list);
    }
    // empty / '*' allow-list → nobody
    const owner = await makeUser();
    for (const list of ['', '*', 'all', 'true']) {
      const { app } = makeApp({ env: personalEnv(list), fetch: tokenFetch() });
      assert.equal((await request(app).post('/api/garmin/personal/connect').set(auth(owner)).send({ apiKey: API_KEY })).status, 404, `list=${list}`);
    }
  });

  test('a JWT whose id is a string doesn\'t match the numeric allow-list (fails closed)', async () => {
    const u = await makeUser();
    const { app } = makeApp({ env: personalEnv(u), fetch: tokenFetch() });
    const strTok = jwt.sign({ id: String(u), role: 'user' }, process.env.JWT_SECRET);
    const res = await request(app).post('/api/garmin/personal/connect').set('Authorization', `Bearer ${strTok}`).send({ apiKey: API_KEY });
    assert.equal(res.status, 404);
  });

  test('every Garmin route: anonymous 401, studio (same id as the owner) 403', async () => {
    const u = await makeUser();
    const { app } = makeApp({ env: { ...personalEnv(u), GARMIN_BUSINESS_ENABLED: 'true', GARMIN_WEBHOOK_SECRET: 'whsec' }, fetch: tokenFetch() });
    const routes = [
      ['get', '/api/garmin/status'], ['post', '/api/garmin/personal/connect'], ['delete', '/api/garmin/personal/connect'],
      ['post', '/api/garmin/sync'], ['post', '/api/garmin/business/authorize'], ['post', '/api/garmin/business/callback'],
      ['delete', '/api/garmin/business/connect'], ['post', '/api/running/import'], ['post', '/api/running/import/batch'],
      ['get', '/api/running/routes/1/export.gpx'],
    ];
    for (const [m, url] of routes) {
      assert.equal((await request(app)[m](url).send({ apiKey: API_KEY })).status, 401, `anon ${m} ${url}`);
      assert.equal((await request(app)[m](url).set(auth(u, 'studio')).send({ apiKey: API_KEY })).status, 403, `studio ${m} ${url}`);
    }
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM garmin_connections')).rows[0].n, 0);
  });
});

// ======================= 3. untrusted files =======================

describe('untrusted files', { skip }, () => {
  const imp = (app, u, buf, name) => request(app).post('/api/running/import').set(auth(u)).attach('file', buf, name);

  test('a long GPX track (150k timed points, e.g. a 42 h ultra at 1 s) imports instead of failing',
    { todo: 'BUG: garmin/fit.js:144,149 Math.min(...times)/Math.max(...times) throw RangeError (stack overflow) above ~120k points, below the 200k point limit; use a loop or reduce' },
    () => {
      const out = G('fit').parseGpx(gpx(150000));
      assert.equal(out.length, 1);
      assert.ok(out[0].geometry.length <= 10000);
      assert.equal(out[0].duration_s, 149999);
    });

  test('the long-GPX crash is reachable through the API (inside a zip) but never becomes a 500', async () => {
    const u = await makeUser();
    const { app } = makeApp();
    // A bare 150k-point GPX is > 10 MB (413), but zipped it is ~1 MB and a zip entry may be 25 MB unpacked.
    const z = await zip([['ultra.gpx', gpx(150000)]]);
    assert.ok(z.length < 10 * 1024 * 1024);
    const res = await imp(app, u, z, 'ultra.zip');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.files, 1);
    // Today: { failed_files: 1, inserted: 0 }. After the fit.js fix: inserted 1.
    assert.equal(res.body.failed_files + res.body.inserted, 1);
  });

  test('nested zips are capped at 2,000 track files in total, not 2,000 per archive',
    { todo: 'BUG: garmin/fit.js:348 checks ZIP_MAX_ENTRIES per archive; with nesting a ~27 KB upload yields 3,000 files (≈1M at the 10 MB cap) for the worker to parse; count files in the shared budget' },
    async () => {
      const tiny = gpx(2);
      const inner = await zip(Array.from({ length: 1000 }, (_, i) => [`r${i}.gpx`, tiny]));
      const outer = await zip([['a.zip', inner], ['b.zip', inner], ['c.zip', inner]]);
      let visited = 0;
      await assert.rejects(G('fit').walkZip(outer, async () => { visited++; }), (e) => e.code === 'ZIP_TOO_MANY');
      assert.ok(visited <= 2000, `visited ${visited}`);
    });

  test('zip entries that lie about their size (declared small, inflate large) are refused without a 500', async () => {
    const u = await makeUser();
    const { app } = makeApp();
    const big = Buffer.concat([gpx(2).subarray(0, 50), Buffer.alloc(3 * 1024 * 1024, 0x20), gpx(2).subarray(50)]);
    const z = await zip([['run.gpx', big]]);
    // Patch both the local header (offset 22) and the central directory (offset 24) uncompressed sizes to 100 bytes.
    const lh = z.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const cd = z.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    z.writeUInt32LE(100, lh + 22);
    z.writeUInt32LE(100, cd + 24);
    const res = await imp(app, u, z, 'lying.zip');
    assert.ok([400, 413].includes(res.status), `status ${res.status} ${res.text}`);
    assert.equal((await runs(u)).length, 0);
  });

  test('zips nested two levels deep: the innermost archive is not opened', async () => {
    const u = await makeUser();
    const { app } = makeApp();
    const deepest = await zip([['deep.gpx', runGpx(Date.UTC(2026, 0, 2, 6))]]);
    const middle = await zip([['level2.zip', deepest], ['mid.gpx', runGpx(Date.UTC(2026, 0, 3, 6))]]);
    const outer = await zip([['level1.zip', middle], ['top.gpx', runGpx(Date.UTC(2026, 0, 4, 6))]]);
    const res = await imp(app, u, outer, 'export.zip');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.inserted, 2, 'top + mid only');
  });

  test('unsafe zip entry names are all refused', () => {
    const { unsafeEntryName } = G('fit');
    for (const n of ['../x.gpx', 'a/../../x.gpx', 'a/..', '/etc/x.gpx', 'C:x.gpx', 'c:/x.gpx', 'a\\..\\x.gpx', 'x.gpx\0.txt', '', 'a'.repeat(1025)]) {
      assert.ok(unsafeEntryName(n), JSON.stringify(n.slice(0, 30)));
    }
    for (const n of ['x.gpx', 'Activity/x.fit', 'a..b.gpx', '..x.gpx', 'DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0.zip']) {
      assert.ok(!unsafeEntryName(n), n);
    }
  });

  test('malformed FIT files give 400 quickly, never 500 or a hang', async () => {
    const u = await makeUser();
    const { app } = makeApp();
    const hdr = (dataSize) => {
      const b = Buffer.alloc(14);
      b[0] = 14; b[1] = 0x20; b.writeUInt16LE(2132, 2); b.writeUInt32LE(dataSize, 4); b.write('.FIT', 8, 'ascii');
      return b;
    };
    const cases = {
      'empty.fit': Buffer.alloc(0),
      'random.fit': crypto.randomBytes(4096),
      'header-only.fit': hdr(0),
      'huge-declared.fit': Buffer.concat([hdr(0xfffffff0), crypto.randomBytes(256)]),
      'truncated.fit': Buffer.concat([hdr(1000), Buffer.from([0x40, 0, 0, 0, 0, 1, 0, 1])]),
      'gpx-named-fit.fit': runGpx(),
    };
    for (const [name, buf] of Object.entries(cases)) {
      const t = Date.now();
      const res = await imp(app, u, buf, name);
      assert.ok([200, 400].includes(res.status), `${name} → ${res.status}`);
      if (res.status === 200) assert.equal(res.body.inserted, 0, name);
      assert.ok(Date.now() - t < 12000, `${name} took ${Date.now() - t} ms`);
    }
  });

  test('XML attacks in TCX and in UTF-16 are refused or inert (no expansion, no file read)', async () => {
    const u = await makeUser();
    const { app } = makeApp();
    const laughs = '<?xml version="1.0"?><!DOCTYPE l [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">]>'
      + '<TrainingCenterDatabase><Activities><Activity Sport="Running"><Id>&c;</Id></Activity></Activities></TrainingCenterDatabase>';
    const xxe = '<?xml version="1.0"?><!DOCTYPE g [<!ENTITY x SYSTEM "file:///etc/passwd">]><gpx><trk><name>&x;</name><trkseg>'
      + '<trkpt lat="32" lon="34.78"/><trkpt lat="32.01" lon="34.78"/></trkseg></trk></gpx>';
    const cases = [
      ['laughs.tcx', Buffer.from(laughs)],
      ['lower.gpx', Buffer.from(xxe.replace('DOCTYPE', 'doctype'))],
      ['utf16.gpx', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xxe, 'utf16le')])],
      ['utf16.tcx', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(laughs, 'utf16le')])],
    ];
    for (const [name, buf] of cases) {
      const res = await imp(app, u, buf, name);
      assert.ok([200, 400].includes(res.status), `${name} → ${res.status}`);
      assert.ok(!res.text.includes('root:') && !res.text.includes('aaaaaaaaaaaaaaaaaaaa'), `${name} expanded`);
    }
    for (const r of await runs(u)) assert.ok(!String(r.title).includes('root:') && !String(r.title).includes('&'), r.title);
  });

  test('GPX export escapes hostile route names and keeps the download header safe', async () => {
    const u = await makeUser();
    const { app } = makeApp();
    const name = 'x"]]></name><evil/>\u0001\r\nContent-Type: text/html\r\n\r\n<script>&amp;';
    const r = await pool.query(`INSERT INTO run_routes (user_id, name, waypoints, geometry, distance_m) VALUES ($1,$2,$3,$3,100) RETURNING id`,
      [u, name, JSON.stringify([[32, 34.78], [32.001, 34.78]])]);
    const res = await request(app).get(`/api/running/routes/${r.rows[0].id}/export.gpx`).set(auth(u)).buffer(true).parse((resp, cb) => {
      let s = ''; resp.on('data', (c) => { s += c; }); resp.on('end', () => cb(null, s));
    });
    assert.equal(res.status, 200);
    assert.match(res.headers['content-disposition'], /^attachment; filename="[A-Za-z0-9._-]+\.gpx"$/);
    assert.ok(!res.body.includes('<evil/>') && !res.body.includes('<script>'), 'markup injected');
    // It must parse as XML with the name intact
    const { XMLParser } = dep('fast-xml-parser');
    const doc = new XMLParser({ processEntities: true, htmlEntities: false }).parse(res.body);
    assert.ok(String(doc.gpx.trk.name).includes(']]>'), 'name round-trips');
  });
});

// ======================= 4. business stub =======================

describe('business stub', { skip }, () => {
  test('only GARMIN_BUSINESS_ENABLED=true turns it on; "1", "yes", "on" keep every route unmounted', async () => {
    const u = await makeUser();
    for (const v of ['1', 'yes', 'on', 'false', '', 'enabled']) {
      const { app } = makeApp({ env: { GARMIN_BUSINESS_ENABLED: v, GARMIN_ENC_KEY: ENC_KEY, GARMIN_WEBHOOK_SECRET: 'whsec' } });
      for (const [m, url] of [['post', '/api/garmin/business/authorize'], ['post', '/api/garmin/business/callback'],
        ['delete', '/api/garmin/business/connect'], ['post', '/api/garmin/business/webhook']]) {
        assert.equal((await request(app)[m](url).set(auth(u)).send({})).status, 404, `${v}: ${m} ${url}`);
      }
    }
    const { app } = makeApp({ env: { GARMIN_BUSINESS_ENABLED: ' TRUE ', GARMIN_ENC_KEY: ENC_KEY, GARMIN_WEBHOOK_SECRET: 'whsec' } });
    assert.equal((await request(app).post('/api/garmin/business/webhook').send({})).status, 401);
  });

  test('webhook signatures: only an exact HMAC of the raw body passes', async () => {
    const SECRET = 'whsec_review';
    const { app, internals } = makeApp({ env: { GARMIN_BUSINESS_ENABLED: 'true', GARMIN_ENC_KEY: ENC_KEY, GARMIN_WEBHOOK_SECRET: SECRET } });
    const body = Buffer.from(JSON.stringify({ activities: [{ userId: 'g1' }] }));
    const good = crypto.createHmac('sha256', SECRET).update(body).digest('hex');
    const send = (sig, b = body) => {
      const r = request(app).post('/api/garmin/business/webhook').set('Content-Type', 'application/json');
      // A string, not a Buffer: with a JSON content type supertest would serialise a Buffer as {"type":"Buffer",...}
      return (sig === undefined ? r : r.set('x-garmin-signature', sig)).send(b.toString('utf8'));
    };
    const bad = [undefined, '', good.slice(0, 63), good + '0', good.replace(/^./, (c) => (c === '0' ? '1' : '0')),
      'z'.repeat(64), crypto.createHmac('sha256', 'other').update(body).digest('hex'),
      crypto.createHmac('sha256', SECRET).update(body.toString() + ' ').digest('hex'), `sha256=${good}`];
    for (const sig of bad) assert.equal((await send(sig)).status, 401, `sig=${String(sig).slice(0, 12)}`);
    assert.equal(internals.webhookQueue.length, 0, 'nothing queued from unsigned requests');
    assert.equal((await send(good.toUpperCase())).status, 200, 'hex case is not significant');
    // No secret configured → every request is refused, even one signed with an empty key
    const nosecret = makeApp({ env: { GARMIN_BUSINESS_ENABLED: 'true', GARMIN_ENC_KEY: ENC_KEY } });
    const emptySig = crypto.createHmac('sha256', '').update(body).digest('hex');
    assert.equal((await request(nosecret.app).post('/api/garmin/business/webhook').set('x-garmin-signature', emptySig).set('Content-Type', 'application/json').send(body.toString('utf8'))).status, 401);
  });

  test('webhook signature check is constant-time (timingSafeEqual) — by inspection', () => {
    const src = fs.readFileSync(path.join(GARMIN_ROOT, 'garmin', 'providers', 'business.js'), 'utf8'); // eslint-disable-line security/detect-non-literal-fs-filename -- test-only: paths are built from GARMIN_ROOT and constants, not from input
    assert.match(src, /crypto\.timingSafeEqual\(/);
    assert.ok(!/\b(signature|sig|given)\s*[!=]==?\s*(expected|digest)|digest\('hex'\)\s*[!=]==/.test(src), 'string compare of signatures');
  });

  test('OAuth: S256 PKCE, only a hash of state at rest, verifier encrypted, ≤ 5 pending per user', async () => {
    const u = await makeUser(), other = await makeUser();
    const { internals } = makeApp({ env: { GARMIN_BUSINESS_ENABLED: 'true', GARMIN_ENC_KEY: ENC_KEY } });
    const o = await internals.oauth.begin(u);
    assert.equal(o.codeChallenge, crypto.createHash('sha256').update(o.codeVerifier).digest('base64url'));
    assert.ok(o.codeVerifier.length >= 43 && o.codeVerifier.length <= 128, 'RFC 7636 verifier length');
    assert.ok(o.state.length >= 32);
    const row = (await pool.query('SELECT * FROM garmin_oauth_states')).rows[0];
    assert.notEqual(row.state_hash, o.state);
    assert.equal(row.state_hash, crypto.createHash('sha256').update(o.state).digest('hex'));
    assert.ok(!row.verifier_enc.includes(Buffer.from(o.codeVerifier)), 'verifier stored in plaintext');
    // Another user can't redeem it, and that attempt doesn't burn it for the owner
    assert.deepEqual(await internals.oauth.verify(other, { code: 'c0de', state: o.state }), { ok: false });
    const v = await internals.oauth.verify(u, { code: 'c0de', state: o.state });
    assert.equal(v.ok, true);
    assert.equal(v.codeVerifier, o.codeVerifier);
    assert.deepEqual(await internals.oauth.verify(u, { code: 'c0de', state: o.state }), { ok: false }, 'single use');
    // At most 5 pending: the oldest is evicted
    const states = [];
    for (let i = 0; i < 7; i++) states.push((await internals.oauth.begin(u)).state);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM garmin_oauth_states WHERE user_id=$1', [u])).rows[0].n, 5);
    assert.deepEqual(await internals.oauth.verify(u, { code: 'c', state: states[0] }), { ok: false });
    assert.equal((await internals.oauth.verify(u, { code: 'c', state: states[6] })).ok, true);
  });

  test('OAuth state can\'t be raced: two concurrent redemptions, one winner', async () => {
    const u = await makeUser();
    const { internals } = makeApp({ env: { GARMIN_BUSINESS_ENABLED: 'true', GARMIN_ENC_KEY: ENC_KEY } });
    const o = await internals.oauth.begin(u);
    const results = await Promise.all(Array.from({ length: 8 }, () => internals.oauth.verify(u, { code: 'c', state: o.state })));
    assert.equal(results.filter((r) => r.ok).length, 1);
  });
});

// ======================= 5. idempotency =======================

describe('idempotency', { skip }, () => {
  test('sequential: file import then provider sync of the same run → one row that adopts the Garmin id', async () => {
    const u = await makeUser();
    const { ingestActivities } = G('ingest');
    await ingestActivities(query, u, [fileAct()]);
    await ingestActivities(query, u, [fileAct({ external_id: 'garmin:123', provider: 'personal', started_at: '2026-11-01T07:00:30.000Z' })]);
    await ingestActivities(query, u, [fileAct({ external_id: 'garmin:123', provider: 'business' })]);
    const rows = await runs(u);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].external_id, 'garmin:123');
  });

  test('concurrent imports of the same file insert it once',
    { todo: 'BUG: garmin/ingest.js:83-107 checks for a near-duplicate, then inserts, with no lock; file rows have external_id NULL so the unique index can\'t catch it (double-click / two tabs → two rows). Take pg_advisory_xact_lock(user_id) in a transaction, or a unique key on (user_id, date_trunc(minute, started_at))' },
    async () => {
      const u = await makeUser();
      const { ingestActivities } = G('ingest');
      await Promise.all(Array.from({ length: 10 }, () => pool.query('SELECT 1'))); // open connections first
      let worst = 0;
      for (let rep = 0; rep < 3; rep++) {
        await pool.query('DELETE FROM run_activities WHERE user_id=$1', [u]);
        await Promise.all(Array.from({ length: 8 }, () => ingestActivities(query, u, [fileAct()])));
        worst = Math.max(worst, (await runs(u)).length);
      }
      assert.equal(worst, 1, `${worst} rows for one run`);
    });

  test('concurrent file import and provider sync of the same run insert it once',
    { todo: 'BUG: garmin/ingest.js:83-107 same race: a file row (external_id NULL) and a sync row (garmin:<id>) for one run both pass the near-duplicate check' },
    async () => {
      const u = await makeUser();
      const { ingestActivities } = G('ingest');
      await Promise.all(Array.from({ length: 10 }, () => pool.query('SELECT 1')));
      await Promise.all([
        ingestActivities(query, u, [fileAct()]),
        ingestActivities(query, u, [fileAct({ external_id: 'garmin:777', provider: 'personal' })]),
        ingestActivities(query, u, [fileAct()]),
        ingestActivities(query, u, [fileAct({ external_id: 'garmin:777', provider: 'personal' })]),
      ]);
      assert.equal((await runs(u)).length, 1);
    });

  test('concurrent provider syncs of the same Garmin id insert it once (unique index backs the check)', async () => {
    const u = await makeUser();
    const { ingestActivities } = G('ingest');
    const res = await Promise.all(Array.from({ length: 6 }, () =>
      ingestActivities(query, u, [fileAct({ external_id: 'garmin:42', provider: 'personal' })])));
    assert.equal((await runs(u)).length, 1);
    assert.equal(res.reduce((s, r) => s + r.inserted, 0), 1);
  });

  test('the same activity id for two different users is two rows (dedupe is per user)', async () => {
    const a = await makeUser(), b = await makeUser();
    const { ingestActivities } = G('ingest');
    for (const u of [a, b]) await ingestActivities(query, u, [fileAct({ external_id: 'garmin:9', provider: 'personal' })]);
    assert.equal((await runs(a)).length, 1);
    assert.equal((await runs(b)).length, 1);
  });

  test('ingest refuses hostile external ids', async () => {
    const u = await makeUser();
    const { ingestActivities } = G('ingest');
    const r = await ingestActivities(query, u, ["garmin:1' OR '1'='1", 'garmin:../x', 'strava:1', 'garmin:' + 'a'.repeat(65), 42, { id: 1 }]
      .map((id) => fileAct({ external_id: id, provider: 'personal' })));
    assert.equal(r.inserted, 0);
    assert.equal(r.skipped, 6);
  });
});
