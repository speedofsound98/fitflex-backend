// Production-mode smoke test (NODE_ENV=production, Render-like env with dummy values).
// The real deployment is cross-site: the browser on your-portfolio-g56q.vercel.app calls
// fitflex-backend-jdd2.onrender.com, so third-party cookies are usually blocked and the app
// relies on the Bearer token. Render sits behind one proxy hop (TRUST_PROXY_HOPS default 1).

const ADMIN_URL = process.env.TEST_PG_ADMIN_URL || 'postgresql://localhost:5432/postgres';
const TEST_DB = 'fitflex_test';
const PROD_ORIGIN = 'https://your-portfolio-g56q.vercel.app';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || `postgresql://localhost:5432/${TEST_DB}`;
process.env.NODE_ENV = 'production';
process.env.JWT_SECRET = 'test-jwt-secret-production-smoke';
process.env.FRONTEND_URL = PROD_ORIGIN;
process.env.ADMIN_SECRET = 'dummy-admin-secret';
process.env.STRIPE_SECRET_KEY = 'sk_test_dummy_not_used_for_network';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_dummy';
process.env.RESEND_API_KEY = '';
process.env.TWILIO_ACCOUNT_SID = '';
process.env.TWILIO_AUTH_TOKEN = '';
process.env.CLOUDINARY_CLOUD_NAME = '';
delete process.env.CORS_EXTRA_ORIGINS;
delete process.env.TRUST_PROXY_HOPS;
for (const k of Object.keys(process.env)) if (k.startsWith('GARMIN_')) delete process.env[k];

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const request = require('supertest');

let app, pool, runningReadyRef, server, base;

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
  let schemaReady, runningReady, garminReady;
  ({ app, pool, schemaReady, runningReady, garminReady } = require('../server'));
  runningReadyRef = runningReady;
  await schemaReady; await runningReady; await garminReady;
  await new Promise((r) => setTimeout(r, 300));
  console.error = origErr;
  // A real listening server, for tests that need a real HTTP client (fetch + FormData).
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => { await new Promise((r) => (server ? server.close(r) : r())); await pool?.end(); });

beforeEach(async () => {
  await pool.query('TRUNCATE run_activities, run_routes, users, studios RESTART IDENTITY CASCADE');
  runningReadyRef?.resetRateLimits?.();
});

const tokenFor = (id, role = 'user') => jwt.sign({ id, role, email: `${role}${id}@test.dev` }, process.env.JWT_SECRET, { expiresIn: '1h' });
const bearer = (id, role) => ({ Authorization: `Bearer ${tokenFor(id, role)}` });
const PASSWORD = 'correct horse battery staple';
async function makeUser(email = `u${Math.random()}@test.dev`) {
  const hash = await bcrypt.hash(PASSWORD, 4);
  const r = await pool.query(`INSERT INTO users (name, email, password) VALUES ('Runner', $1, $2) RETURNING id`, [email, hash]);
  return { id: r.rows[0].id, email };
}
const RUN = { started_at: '2026-11-01T07:00:00Z', distance_m: 5000, duration_s: 1500 };
const GPX = (() => {
  let s = '<?xml version="1.0"?><gpx version="1.1"><trk><type>running</type><trkseg>';
  for (let i = 0; i <= 20; i++) s += `<trkpt lat="${(32 + i * 0.00135).toFixed(6)}" lon="34.78"><time>${new Date(Date.UTC(2026, 9, 1, 6) + i * 60000).toISOString()}</time></trkpt>`;
  return s + '</trkseg></trk></gpx>';
})();

// ======================= CORS =======================

test('CORS: only the real Vercel origin is allowed, with credentials', async () => {
  const ok = await request(app).get('/api/ping').set('Origin', PROD_ORIGIN);
  assert.equal(ok.headers['access-control-allow-origin'], PROD_ORIGIN);
  assert.equal(ok.headers['access-control-allow-credentials'], 'true');
  for (const origin of [
    'http://localhost:5173', 'http://127.0.0.1:5173', 'http://192.168.1.20:5173',
    'https://your-portfolio-g56q.vercel.app.evil.com', 'https://evil-your-portfolio-g56q.vercel.app',
    'http://your-portfolio-g56q.vercel.app', 'https://fitflex-frontend-git-main-nadavs-projects-e8991760.vercel.app',
    'https://fitflex-backend-jdd2.onrender.com', 'null',
  ]) {
    const res = await request(app).get('/api/ping').set('Origin', origin);
    assert.equal(res.headers['access-control-allow-origin'], undefined, origin);
  }
});

test('CORS preflight: the Vercel origin may send Authorization + JSON/multipart to the running and import APIs', async () => {
  for (const [url, method, hdrs] of [
    ['/api/running/activities', 'POST', 'authorization,content-type'],
    ['/api/running/activities/1', 'DELETE', 'authorization'],
    ['/api/running/prefs', 'PATCH', 'authorization,content-type'],
    ['/api/running/import/batch', 'POST', 'authorization'],
  ]) {
    const res = await request(app).options(url).set('Origin', PROD_ORIGIN)
      .set('Access-Control-Request-Method', method).set('Access-Control-Request-Headers', hdrs);
    assert.ok([200, 204].includes(res.status), `${method} ${url} → ${res.status}`);
    assert.equal(res.headers['access-control-allow-origin'], PROD_ORIGIN);
    assert.ok(res.headers['access-control-allow-methods'].split(',').includes(method), `${method} allowed`);
    assert.match(res.headers['access-control-allow-headers'].toLowerCase(), /authorization/);
  }
  const evil = await request(app).options('/api/running/activities').set('Origin', 'https://evil.example')
    .set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'authorization');
  assert.equal(evil.headers['access-control-allow-origin'], undefined);
});

// ======================= auth without cookies =======================

test('login → Bearer token works with no cookies at all (cross-site cookies blocked)', async () => {
  const u = await makeUser();
  const login = await request(app).post('/api/login').set('Origin', PROD_ORIGIN).send({ email: u.email, password: PASSWORD });
  assert.equal(login.status, 200);
  assert.ok(typeof login.body.token === 'string' && login.body.token.length > 20, 'token in the body');
  // The cookie is still set for browsers that allow it: Secure + SameSite=None in production
  const cookie = String(login.headers['set-cookie'] || '');
  assert.match(cookie, /fitflex_token=/);
  assert.match(cookie, /Secure/i);
  assert.match(cookie, /SameSite=None/i);
  assert.match(cookie, /HttpOnly/i);
  // Every running call with only the Bearer header (supertest sends no cookies)
  const H = { Authorization: `Bearer ${login.body.token}`, Origin: PROD_ORIGIN };
  assert.equal((await request(app).get('/api/running/stats').set(H)).status, 200);
  const created = await request(app).post('/api/running/activities').set(H).send(RUN);
  assert.equal(created.status, 201);
  assert.equal((await request(app).get('/api/running/activities').set(H)).body.activities.length, 1);
  assert.equal((await request(app).delete(`/api/running/activities/${created.body.activity.id}`).set(H)).status, 200);
  assert.equal((await request(app).get('/api/garmin/status').set(H)).status, 200);
  // and without it, 401
  assert.equal((await request(app).get('/api/running/stats').set('Origin', PROD_ORIGIN)).status, 401);
});

test('a stale cookie does not override a valid Bearer token (the live-launch lockout)', async () => {
  const u = await makeUser();
  const stale = jwt.sign({ id: u.id, role: 'user', exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET);
  const res = await request(app).get('/api/running/stats')
    .set('Cookie', `fitflex_token=${stale}`).set(bearer(u.id));
  assert.equal(res.status, 200);
});

test('auth still works cookie-only, still rejects forged/expired tokens, and the Bearer identity wins', async () => {
  const [a, b] = [await makeUser(), await makeUser()];
  const ok = (id) => jwt.sign({ id, role: 'user' }, process.env.JWT_SECRET);
  const forged = jwt.sign({ id: a.id, role: 'user' }, 'not-the-secret');
  const expired = jwt.sign({ id: a.id, role: 'user', exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET);
  const get = () => request(app).get('/api/running/prefs');
  assert.equal((await get().set('Cookie', `fitflex_token=${ok(a.id)}`)).status, 200);
  assert.equal((await get()).status, 401);
  assert.equal((await get().set('Authorization', `Bearer ${forged}`)).status, 401);
  assert.equal((await get().set('Authorization', `Bearer ${expired}`).set('Cookie', `fitflex_token=${forged}`)).status, 401);
  // both valid but different users: the Bearer one (current session) is who you are
  const r = await request(app).get('/api/running/people').set('Authorization', `Bearer ${ok(b.id)}`).set('Cookie', `fitflex_token=${ok(a.id)}`);
  assert.equal(r.status, 200);
  assert.ok(r.body.people.every(p => p.id !== b.id)); // the list never includes yourself
});

// ======================= uploads =======================

test('a browser-style FormData upload carries Content-Length and imports (real HTTP, fetch + FormData)', async () => {
  const u = await makeUser();
  const fd = new FormData();
  fd.append('tz', 'Asia/Jerusalem');
  fd.append('files', new Blob([GPX], { type: 'application/gpx+xml' }), 'morning.gpx');
  const res = await fetch(`${base}/api/running/import/batch`, {
    method: 'POST', body: fd, headers: { Authorization: `Bearer ${tokenFor(u.id)}`, Origin: PROD_ORIGIN },
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.inserted, 1);
  assert.equal(res.headers.get('access-control-allow-origin'), PROD_ORIGIN);
  // single-file endpoint, same client
  const fd2 = new FormData();
  fd2.append('file', new Blob([GPX.replace('2026-10-01', '2026-10-02')]), 'second.gpx');
  const r2 = await fetch(`${base}/api/running/import`, { method: 'POST', body: fd2, headers: { Authorization: `Bearer ${tokenFor(u.id)}` } });
  assert.equal(r2.status, 200);
});

test('an upload without Content-Length (chunked stream) gets 411, not a hang or 500', async () => {
  const u = await makeUser();
  const boundary = '----fitflexboundary';
  const raw = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.gpx"\r\nContent-Type: application/gpx+xml\r\n\r\n${GPX}\r\n--${boundary}--\r\n`;
  const res = await fetch(`${base}/api/running/import`, {
    method: 'POST', duplex: 'half', body: Readable.toWeb(Readable.from([Buffer.from(raw)])),
    headers: { Authorization: `Bearer ${tokenFor(u.id)}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(res.status, 411);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM run_activities')).rows[0].n, 0);
});

// ======================= helmet =======================

test('helmet headers are present on API responses (incl. errors and the GPX export)', async () => {
  const u = await makeUser();
  const route = (await request(app).post('/api/running/routes').set(bearer(u.id)).send({ name: 'Loop', waypoints: [[32.08, 34.78], [32.09, 34.78]] })).body.route;
  for (const [label, res] of [
    ['ping', await request(app).get('/api/ping')],
    ['401', await request(app).get('/api/running/stats')],
    ['200 json', await request(app).get('/api/running/stats').set(bearer(u.id))],
    ['gpx export', await request(app).get(`/api/running/routes/${route.id}/export.gpx`).set(bearer(u.id))],
  ]) {
    assert.match(res.headers['strict-transport-security'] || '', /max-age=\d+/, label);
    assert.equal(res.headers['x-content-type-options'], 'nosniff', label);
    assert.ok(res.headers['content-security-policy'], `${label}: CSP`);
    assert.ok(res.headers['x-frame-options'] || /frame-ancestors/.test(res.headers['content-security-policy']), `${label}: framing`);
    assert.ok(res.headers['referrer-policy'], `${label}: referrer-policy`);
    assert.equal(res.headers['x-powered-by'], undefined, `${label}: x-powered-by`);
    assert.equal(res.headers['cross-origin-resource-policy'], 'cross-origin', `${label}: CORP lets the Vercel app read it`);
  }
});

test('production errors don\'t leak stack traces', async () => {
  const bad = await request(app).post('/api/running/activities').set(bearer(1)).set('Content-Type', 'application/json').send('{"x": nope}');
  assert.equal(bad.status, 400);
  assert.doesNotMatch(bad.text, /SyntaxError|at .*\.js:\d+|node_modules/);
  const nf = await request(app).get('/api/does-not-exist');
  assert.equal(nf.status, 404);
  assert.doesNotMatch(nf.text, /at .*\.js:\d+|node_modules/);
});

// ======================= rate limits behind the proxy =======================

test('running write limits key on the user, not the (proxied) IP', async () => {
  const a = await makeUser(), b = await makeUser();
  // a writes from 60 different client IPs: still one budget
  for (let i = 0; i < 60; i++) {
    const res = await request(app).post('/api/running/activities').set(bearer(a.id)).set('X-Forwarded-For', `10.0.${i}.1`)
      .send({ ...RUN, started_at: new Date(Date.UTC(2026, 0, 1) + i * 36e5).toISOString() });
    assert.equal(res.status, 201, `write #${i + 1}`);
  }
  assert.equal((await request(app).post('/api/running/activities').set(bearer(a.id)).set('X-Forwarded-For', '10.9.9.9').send(RUN)).status, 429);
  // b behind the same NAT/proxy IP as a's last request is unaffected
  assert.equal((await request(app).post('/api/running/activities').set(bearer(b.id)).set('X-Forwarded-For', '10.0.59.1').send(RUN)).status, 201);
});

test('IP-keyed limits (login) see the real client behind one proxy hop, and a spoofed X-Forwarded-For prefix doesn\'t evade them', async () => {
  const u = await makeUser();
  const attempt = (xff) => request(app).post('/api/login').set('X-Forwarded-For', xff).send({ email: u.email, password: 'wrong' });
  for (let i = 0; i < 20; i++) assert.equal((await attempt(`${i}.${i}.${i}.${i}, 203.0.113.7`)).status, 401, `attempt ${i + 1}`);
  // The 21st from the same real client is limited, whatever the client put in front
  const limited = await attempt('198.51.100.99, 203.0.113.7');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['ratelimit-limit'], '20');
  // A different real client (the hop Render appends) is not
  assert.equal((await attempt('203.0.113.8')).status, 401);
});

// ======================= Garmin off by default =======================

test('with no GARMIN_* env, Garmin is off: status is empty, personal/business routes 404, file import still works', async () => {
  const u = await makeUser();
  assert.deepEqual((await request(app).get('/api/garmin/status').set(bearer(u.id))).body, { providers: [] });
  assert.equal((await request(app).post('/api/garmin/personal/connect').set(bearer(u.id)).send({ apiKey: 'x'.repeat(40) })).status, 404);
  assert.equal((await request(app).post('/api/garmin/sync').set(bearer(u.id)).send({})).status, 404);
  for (const p of ['authorize', 'callback', 'webhook']) {
    assert.equal((await request(app).post(`/api/garmin/business/${p}`).set(bearer(u.id)).send({})).status, 404, p);
  }
  const imp = await request(app).post('/api/running/import').set(bearer(u.id)).attach('file', Buffer.from(GPX), 'run.gpx');
  assert.equal(imp.status, 200);
  assert.equal(imp.body.inserted, 1);
});
