// Security tests for the running feature: IDOR, mass assignment, body limits,
// garbage input, injection probes, cascades, pagination, rate limits.
// Happy paths live in running.test.js; this file only tries to break things.
// Same throwaway-DB setup as running.test.js; run with `npm test`.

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

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');
const request = require('supertest');

let app, pool, _test;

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
  ({ app, pool, schemaReady, runningReady } = require('../server'));
  ({ _test } = require('../running'));
  await schemaReady;
  await runningReady;
  await new Promise(r => setTimeout(r, 300));
  console.error = origErr;
});

after(async () => { await pool?.end(); });

beforeEach(async () => {
  await pool.query('TRUNCATE run_activities, run_routes, users, studios RESTART IDENTITY CASCADE');
});

const tokenFor = (id, role) => jwt.sign({ id, role, email: `${role}${id}@test.dev` }, process.env.JWT_SECRET);
const auth = (id, role = 'user') => ({ Authorization: `Bearer ${tokenFor(id, role)}` });

async function makeUser() {
  const r = await pool.query(
    `INSERT INTO users (name, email, password) VALUES ($1,$2,'x') RETURNING id`,
    [`u${Math.random()}`, `u${Math.random()}@test.dev`]
  );
  return r.rows[0].id;
}

// ~1.11 km due north along a meridian.
const LINE = [[32.08, 34.78], [32.085, 34.78], [32.09, 34.78]];
const RUN = { started_at: '2026-11-01T07:00:00Z', distance_m: 5000, duration_s: 1500 };

const api = () => request(app);
async function makeRoute(u, body = {}) {
  const res = await api().post('/api/running/routes').set(auth(u)).send({ name: 'R', waypoints: LINE, ...body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.route;
}
async function makeRun(u, body = {}) {
  const res = await api().post('/api/running/activities').set(auth(u)).send({ ...RUN, ...body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.activity;
}
const dbRow = async (table, id) =>
  (await pool.query(`SELECT * FROM ${table} WHERE id=$1`, [id])).rows[0]; // table names are literals in this file
function send(method, url, headers, body) {
  let r = api()[method](url);
  if (headers) r = r.set(headers);
  return body === undefined ? r : r.send(body);
}

// Every /api/running endpoint. Keep in sync with running.js; the Semgrep rule
// in .semgrep/running.yml guards the auth side, this list guards the tests.
const ENDPOINTS = [
  ['get', '/api/running/routes'],
  ['post', '/api/running/routes', { name: 'x', waypoints: LINE }],
  ['get', '/api/running/routes/1'],
  ['patch', '/api/running/routes/1', { name: 'x' }],
  ['delete', '/api/running/routes/1'],
  ['get', '/api/running/activities'],
  ['post', '/api/running/activities', RUN],
  ['get', '/api/running/activities/1'],
  ['patch', '/api/running/activities/1', { title: 'x' }],
  ['delete', '/api/running/activities/1'],
  ['get', '/api/running/prefs'],
  ['patch', '/api/running/prefs', { unit: 'mi' }],
  ['get', '/api/running/stats'],
];

// ======================= auth / role =======================

test('every running endpoint refuses anonymous callers (401) and studios (403)', async () => {
  const u = await makeUser();
  // A studio whose numeric id equals a member's id must still be refused (role confusion).
  for (const [method, url, body] of ENDPOINTS) {
    assert.equal((await send(method, url, null, body)).status, 401, `anon ${method} ${url}`);
    assert.equal((await send(method, url, auth(u, 'studio'), body)).status, 403, `studio ${method} ${url}`);
  }
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM run_routes')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM run_activities')).rows[0].n, 0);
});

test('a forged or expired token is refused', async () => {
  const u = await makeUser();
  const forged = jwt.sign({ id: u, role: 'user' }, 'not-the-secret');
  const expired = jwt.sign({ id: u, role: 'user', exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET);
  for (const t of [forged, expired, 'garbage']) {
    assert.equal((await api().get('/api/running/stats').set('Authorization', `Bearer ${t}`)).status, 401);
  }
});

// ======================= IDOR =======================

test('IDOR matrix: user B gets 404 on every per-id route and A\'s rows are unchanged', async () => {
  const a = await makeUser(), b = await makeUser();
  const route = await makeRoute(a, { name: 'A route' });
  const run = await makeRun(a, { title: 'A run', route_id: route.id });
  const routeBefore = await dbRow('run_routes', route.id);
  const runBefore = await dbRow('run_activities', run.id);

  const cases = [
    ['get', `/api/running/routes/${route.id}`],
    ['patch', `/api/running/routes/${route.id}`, { name: 'pwned' }],
    ['patch', `/api/running/routes/${route.id}`, { waypoints: [[0, 0], [1, 1]] }],
    ['delete', `/api/running/routes/${route.id}`],
    ['get', `/api/running/activities/${run.id}`],
    ['patch', `/api/running/activities/${run.id}`, { title: 'pwned' }],
    ['patch', `/api/running/activities/${run.id}`, { route_id: null, geometry: null }],
    ['patch', `/api/running/activities/${run.id}`, { distance_m: 1 }],
    ['delete', `/api/running/activities/${run.id}`],
  ];
  for (const [method, url, body] of cases) {
    const res = await send(method, url, auth(b), body);
    assert.equal(res.status, 404, `${method} ${url} ${JSON.stringify(body)}`);
    // 404 body must not echo A's data
    assert.ok(!JSON.stringify(res.body).includes('A r'), 'leaked owner data');
  }
  assert.deepEqual(await dbRow('run_routes', route.id), routeBefore);
  assert.deepEqual(await dbRow('run_activities', run.id), runBefore);

  // B's lists and stats show nothing of A's.
  assert.deepEqual((await api().get('/api/running/routes').set(auth(b))).body.routes, []);
  assert.deepEqual((await api().get('/api/running/activities').set(auth(b))).body.activities, []);
  const stats = (await api().get('/api/running/stats').set(auth(b))).body;
  assert.equal(stats.totals.all.runs, 0);
  assert.equal(stats.totals.all.distance_m, 0);
});

test('404 for a missing id looks the same as 404 for someone else\'s id', async () => {
  const a = await makeUser(), b = await makeUser();
  const run = await makeRun(a);
  const other = await api().get(`/api/running/activities/${run.id}`).set(auth(b));
  const missing = await api().get('/api/running/activities/999999').set(auth(b));
  assert.equal(other.status, 404);
  assert.deepEqual(other.body, missing.body);
});

test('route swapping: a PATCH can\'t attach another user\'s route (400) and the run is unchanged', async () => {
  const a = await makeUser(), b = await makeUser();
  const aRoute = await makeRoute(a);
  const bRun = await makeRun(b);
  const beforeRow = await dbRow('run_activities', bRun.id);
  const res = await api().patch(`/api/running/activities/${bRun.id}`).set(auth(b)).send({ route_id: aRoute.id });
  assert.equal(res.status, 400);
  assert.deepEqual(await dbRow('run_activities', bRun.id), beforeRow);
  // Also on create
  const create = await api().post('/api/running/activities').set(auth(b)).send({ ...RUN, route_id: aRoute.id });
  assert.equal(create.status, 400);
  // And a's route geometry never leaks through a run of b's
  assert.ok(!JSON.stringify(create.body).includes('32.085'));
});

// ======================= mass assignment =======================

test('mass assignment: user_id, id and created_at in a POST are ignored', async () => {
  const a = await makeUser(), b = await makeUser();
  const run = (await api().post('/api/running/activities').set(auth(a))
    .send({ ...RUN, user_id: b, id: 4242, created_at: '2001-01-01T00:00:00Z' })).body.activity;
  const row = await dbRow('run_activities', run.id);
  assert.equal(row.user_id, a);
  assert.notEqual(row.id, 4242);
  assert.ok(row.created_at.getFullYear() > 2001);

  const route = (await api().post('/api/running/routes').set(auth(a))
    .send({ name: 'x', waypoints: LINE, user_id: b, id: 4243, created_at: '2001-01-01T00:00:00Z', distance_m: 1 })).body.route;
  const rrow = await dbRow('run_routes', route.id);
  assert.equal(rrow.user_id, a);
  assert.notEqual(rrow.id, 4243);
  assert.ok(rrow.created_at.getFullYear() > 2001);
  assert.ok(rrow.distance_m > 1000, 'distance must come from geometry');
});

test('mass assignment: user_id, id, created_at, source and distance in a PATCH are ignored', async () => {
  const a = await makeUser(), b = await makeUser();
  const run = await makeRun(a);
  const res = await api().patch(`/api/running/activities/${run.id}`).set(auth(a))
    .send({ title: 'renamed', user_id: b, id: 4242, created_at: '2001-01-01T00:00:00Z', source: 'gpx' });
  assert.equal(res.status, 200);
  const row = await dbRow('run_activities', run.id);
  assert.equal(row.title, 'renamed');
  assert.equal(row.user_id, a);
  assert.equal(row.id, run.id);
  assert.equal(row.source, 'manual');
  assert.ok(row.created_at.getFullYear() > 2001);

  // Only ignored fields → nothing to update, and nothing changed.
  const onlyBad = await api().patch(`/api/running/activities/${run.id}`).set(auth(a)).send({ user_id: b, source: 'gpx' });
  assert.equal(onlyBad.status, 400);
  assert.equal((await dbRow('run_activities', run.id)).user_id, a);

  const route = await makeRoute(a);
  const rres = await api().patch(`/api/running/routes/${route.id}`).set(auth(a))
    .send({ name: 'renamed', user_id: b, distance_m: 1, created_at: '2001-01-01T00:00:00Z' });
  assert.equal(rres.status, 200);
  const rrow = await dbRow('run_routes', route.id);
  assert.equal(rrow.user_id, a);
  assert.equal(rrow.distance_m, route.distance_m);
});

test('mass assignment: a client can\'t label a manual run as source "gpx"',
  { todo: 'BUG: running.js:357 (readActivityBody) trusts body.source === "gpx", so any client can mark a hand-typed run as a GPS track' },
  async () => {
    const a = await makeUser();
    const run = await makeRun(a, { source: 'gpx' });
    assert.equal((await dbRow('run_activities', run.id)).source, 'manual');
  });

test('mass assignment: prefs ignore unknown keys', async () => {
  const a = await makeUser();
  await api().patch('/api/running/prefs').set(auth(a)).send({ unit: 'mi', admin: true, user_id: 99 });
  const stored = (await pool.query('SELECT running_prefs FROM users WHERE id=$1', [a])).rows[0].running_prefs;
  assert.deepEqual(Object.keys(stored).sort(), ['unit', 'weekly_goal_km']);
});

// ======================= body limits =======================

test('body limits: 1.5 MB to /api/running/routes is 413; the 1 MB limit doesn\'t leak to other routes', async () => {
  const a = await makeUser();
  const huge = { name: 'x'.repeat(1.5 * 1024 * 1024), waypoints: LINE };
  assert.equal((await api().post('/api/running/routes').set(auth(a)).send(huge)).status, 413);

  const big = { name: 'x'.repeat(200 * 1024) };
  assert.equal((await api().post('/api/nutrition').set(auth(a)).send(big)).status, 413);
  // Lookalike prefixes and case variants get the small limit too
  assert.equal((await api().post('/api/runningx').set(auth(a)).send(big)).status, 413);
  assert.equal((await api().post('/api/running').set(auth(a)).send(big)).status, 413);
  assert.equal((await api().post('/API/RUNNING/routes').set(auth(a)).send(big)).status, 413);
  // ...while a 200 KB body is fine where the big limit applies
  const ok = await api().post('/api/running/routes').set(auth(a)).send({ ...big, waypoints: LINE });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.route.name.length, 120, 'name is clamped to 120 chars');
});

test('size caps: 500 waypoints / 10,000 geometry points OK; 501 / 10,001 rejected', async () => {
  const a = await makeUser();
  const pts = (n) => Array.from({ length: n }, (_, i) => [32 + i * 1e-5, 34.78]);
  assert.equal((await api().post('/api/running/routes').set(auth(a)).send({ name: 'x', waypoints: pts(500) })).status, 201);
  assert.equal((await api().post('/api/running/routes').set(auth(a)).send({ name: 'x', waypoints: pts(501) })).status, 400);
  assert.equal((await api().post('/api/running/routes').set(auth(a))
    .send({ name: 'x', waypoints: LINE, geometry: pts(10000) })).status, 201);
  assert.equal((await api().post('/api/running/routes').set(auth(a))
    .send({ name: 'x', waypoints: LINE, geometry: pts(10001) })).status, 400);
  assert.equal((await api().post('/api/running/activities').set(auth(a))
    .send({ ...RUN, geometry: pts(10001) })).status, 400);
  assert.equal((await api().post('/api/running/activities').set(auth(a))
    .send({ ...RUN, geometry: pts(10000) })).status, 201);
});

// ======================= garbage input =======================

const BAD_NUMBERS = [NaN, Infinity, -Infinity, '1e400', -1, -5000, [], [5000], [1, 2], {}, 'abc', true, null];
// JSON can't carry NaN/Infinity; supertest sends them as null. Still worth probing.

test('garbage numbers in run bodies give 400, never 500', async () => {
  const a = await makeUser();
  for (const field of ['distance_m', 'duration_s', 'elevation_gain_m']) {
    for (const v of BAD_NUMBERS) {
      const res = await api().post('/api/running/activities').set(auth(a)).send({ ...RUN, [field]: v });
      assert.notEqual(res.status, 500, `${field}=${JSON.stringify(v)}`);
      // null elevation is a legitimate "unknown" (NaN/Infinity arrive as null in JSON); everything else is a 400
      if (field === 'elevation_gain_m' && JSON.stringify(v ?? null) === 'null') continue;
      // Values Number() coerces to a valid number ([], [5000], true) are covered by the todo test below
      if ((Array.isArray(v) && v.length <= 1) || v === true) continue;
      assert.equal(res.status, 400, `${field}=${JSON.stringify(v)} → ${res.status}`);
    }
  }
});

test('one-element arrays and booleans are rejected where numbers belong',
  { todo: 'BUG: running.js:29-33 intIn() uses Number(v), so [5000] → 5000 and true → 1 pass validation (also running.js:451, PATCH /prefs weekly_goal_km)' },
  async () => {
    const a = await makeUser();
    for (const body of [{ ...RUN, distance_m: [5000] }, { ...RUN, duration_s: true }, { ...RUN, elevation_gain_m: [10] },
      { ...RUN, elevation_gain_m: [] }]) {
      assert.equal((await api().post('/api/running/activities').set(auth(a)).send(body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await api().patch('/api/running/prefs').set(auth(a)).send({ weekly_goal_km: [40] })).status, 400);
  });

test('garbage coordinates and waypoint lists give 400, never 500', async () => {
  const a = await makeUser();
  const bad = [
    null, 'string', 42, {}, [], [LINE[0]], [null, null],
    // [[NaN, 0], …] arrives as [[null, 0], …]: covered by the Null Island todo test below
    [['1e400', 0], [0, 0]], [[0, 181], [0, 0]], [[-91, 0], [0, 0]],
    [[0], [0, 0]], [{ lat: 0, lng: 0 }, { lat: 1, lng: 1 }], [['0x10', 0], [0, 0]].map(p => p.join()),
  ];
  for (const waypoints of bad) {
    const res = await api().post('/api/running/routes').set(auth(a)).send({ name: 'x', waypoints });
    assert.equal(res.status, 400, `waypoints=${JSON.stringify(waypoints)} → ${res.status}`);
  }
  for (const geometry of bad.filter(g => g !== null)) {
    const res = await api().post('/api/running/routes').set(auth(a)).send({ name: 'x', waypoints: LINE, geometry });
    assert.equal(res.status, 400, `geometry=${JSON.stringify(geometry)} → ${res.status}`);
  }
  assert.equal((await api().get('/api/running/routes').set(auth(a))).body.routes.length, 0);
});

test('null, empty and boolean coordinates are rejected, not turned into 0,0',
  { todo: 'BUG: running.js:20 (parseLatLngs) uses Number(), so null/""/false → 0 and true → 1: a [[null,null],…] route starts at Null Island (0,0)' },
  async () => {
    const a = await makeUser();
    for (const first of [[null, null], ['', ''], [false, false], [true, true]]) {
      const res = await api().post('/api/running/routes').set(auth(a)).send({ name: 'x', waypoints: [first, LINE[0]] });
      assert.equal(res.status, 400, `first point ${JSON.stringify(first)} → ${res.status}`);
    }
  });

test('garbage start times give 400, never 500', async () => {
  const a = await makeUser();
  for (const started_at of [null, '', 'nope', 0, -1, '1970-01-01T00:00:00Z', '9999-12-31', '+275760-09-13T00:00:00Z', [], {}, true]) {
    const res = await api().post('/api/running/activities').set(auth(a)).send({ ...RUN, started_at });
    assert.equal(res.status, 400, `started_at=${JSON.stringify(started_at)} → ${res.status}`);
  }
});

test('garbage ids in the path give 404, never 500', async () => {
  const a = await makeUser();
  await makeRoute(a); await makeRun(a);
  const ids = ['0', '-1', '2147483648', '99999999999999999999', 'abc', '1.5', '1e3x', '%20', 'null', '1;DROP TABLE users'];
  for (const id of ids) {
    for (const [method, base, body] of [
      ['get', 'routes'], ['patch', 'routes', { name: 'x' }], ['delete', 'routes'],
      ['get', 'activities'], ['patch', 'activities', { title: 'x' }], ['delete', 'activities'],
    ]) {
      const res = await send(method, `/api/running/${base}/${encodeURIComponent(id)}`, auth(a), body);
      assert.equal(res.status, 404, `${method} ${base}/${id} → ${res.status}`);
    }
  }
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM run_routes')).rows[0].n, 1);
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n, 1);
});

test('garbage route_id in a run body gives 400, never 500', async () => {
  const a = await makeUser();
  for (const route_id of [0, -1, 2147483648, 'abc', [], {}, '1; DROP TABLE run_routes']) {
    const res = await api().post('/api/running/activities').set(auth(a)).send({ ...RUN, route_id });
    assert.equal(res.status, 400, `route_id=${JSON.stringify(route_id)} → ${res.status}`);
  }
});

test('non-object JSON bodies give 400, never 500', async () => {
  const a = await makeUser();
  for (const raw of ['[]', '"x"', '123', 'null', '{bad json']) {
    for (const url of ['/api/running/routes', '/api/running/activities']) {
      const res = await api().post(url).set(auth(a)).set('Content-Type', 'application/json').send(raw);
      assert.equal(res.status, 400, `${url} body=${raw} → ${res.status}`);
    }
  }
});

// ======================= injection probes in query strings =======================

test('SQL injection probes in tz, before, before_id, weeks and limit never 500, tz falls back to UTC', async () => {
  const a = await makeUser();
  await makeRun(a);
  const probes = [
    "UTC'; DROP TABLE run_activities;--", "' OR '1'='1", '1 OR 1=1', '1); SELECT pg_sleep(5);--',
    'Europe/London\'--', '../../etc/passwd', 'x'.repeat(5000), '%00', 'NaN', 'Infinity', '1e400',
    '+275760-09-13T00:00:00Z', // largest JS date
  ];
  for (const p of probes) {
    const q = encodeURIComponent(p);
    const stats = await api().get(`/api/running/stats?tz=${q}&weeks=${q}`).set(auth(a));
    assert.equal(stats.status, 200, `stats probe ${p}`);
    assert.equal(stats.body.tz, 'UTC');
    assert.equal(stats.body.weekly.length, 12);
    for (const param of ['before', 'before_id', 'limit']) {
      const res = await api().get(`/api/running/activities?${param}=${q}`).set(auth(a));
      assert.ok([200, 400].includes(res.status), `activities ${param}=${p} → ${res.status}`);
    }
  }
  // Repeated params arrive as arrays in Express — also not a 500
  for (const param of ['tz', 'weeks', 'before', 'before_id', 'limit']) {
    const r1 = await api().get(`/api/running/stats?${param}=1&${param}=2`).set(auth(a));
    const r2 = await api().get(`/api/running/activities?${param}=1&${param}=2`).set(auth(a));
    assert.ok([200, 400].includes(r1.status) && [200, 400].includes(r2.status), `array ${param}`);
  }
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM run_activities')).rows[0].n, 1);
});

test('a cursor date JS accepts but Postgres can\'t store gives 400, not 500',
  { todo: 'BUG: running.js:257-258 (GET /activities cursor) only checks isNaN, so before=-271821-04-20 (valid JS, out of Postgres range) reaches the query and returns 500' },
  async () => {
    const a = await makeUser();
    // Valid JS dates outside Postgres' timestamptz range (4713 BC .. 294276 AD)
    for (const before of ['-271821-04-20T00:00:00Z', '-010000-01-01T00:00:00Z']) {
      const res = await api().get(`/api/running/activities?before=${encodeURIComponent(before)}`).set(auth(a));
      assert.equal(res.status, 400, `before=${before} → ${res.status}`);
    }
  });

test('limit is clamped to 1..50', async () => {
  const a = await makeUser();
  for (let i = 0; i < 55; i++) {
    await pool.query(
      `INSERT INTO run_activities (user_id, title, started_at, distance_m, duration_s) VALUES ($1,'r',$2,1000,300)`,
      [a, new Date(Date.UTC(2026, 0, 1) + i * 36e5)]
    );
  }
  const len = async (q) => (await api().get(`/api/running/activities${q}`).set(auth(a))).body.activities.length;
  assert.equal(await len('?limit=1000'), 20);  // out of range → default
  assert.equal(await len('?limit=50'), 50);
  assert.equal(await len('?limit=0'), 20);
  assert.equal(await len('?limit=-5'), 20);
});

// ======================= cascades =======================

test('cascade: deleting a route keeps its runs with route_id NULL', async () => {
  const a = await makeUser();
  const route = await makeRoute(a);
  const run = await makeRun(a, { route_id: route.id });
  assert.equal((await api().delete(`/api/running/routes/${route.id}`).set(auth(a))).status, 200);
  const row = await dbRow('run_activities', run.id);
  assert.ok(row, 'run survives');
  assert.equal(row.route_id, null);
  assert.equal(row.distance_m, run.distance_m);
  const fetched = (await api().get(`/api/running/activities/${run.id}`).set(auth(a))).body.activity;
  assert.equal(fetched.route_name, null);
});

test('cascade: deleting a user removes their routes and runs, and nobody else\'s', async () => {
  const a = await makeUser(), b = await makeUser();
  await makeRoute(a); await makeRun(a);
  const bRoute = await makeRoute(b); const bRun = await makeRun(b);
  await pool.query('DELETE FROM users WHERE id=$1', [a]);
  const count = async (t) => (await pool.query(`SELECT COUNT(*)::int AS n FROM ${t} WHERE user_id=$1`, [a])).rows[0].n;
  assert.equal(await count('run_routes'), 0);
  assert.equal(await count('run_activities'), 0);
  assert.ok(await dbRow('run_routes', bRoute.id));
  assert.ok(await dbRow('run_activities', bRun.id));
});

// ======================= pagination =======================

test('pagination: 3 pages with tied start times and deletes between pages have no gaps or duplicates', async () => {
  const a = await makeUser();
  // 8 runs: three share one timestamp, two share another.
  const times = [
    '2026-11-05T07:00:00Z', '2026-11-04T07:00:00Z', '2026-11-04T07:00:00Z', '2026-11-04T07:00:00Z',
    '2026-11-03T07:00:00Z', '2026-11-02T07:00:00Z', '2026-11-02T07:00:00Z', '2026-11-01T07:00:00Z',
  ];
  const ids = [];
  for (const t of times) ids.push((await makeRun(a, { started_at: t })).id);
  const page = async (cursor) => {
    const q = cursor ? `&before=${encodeURIComponent(cursor.started_at)}&before_id=${cursor.id}` : '';
    const res = await api().get(`/api/running/activities?limit=3${q}`).set(auth(a));
    assert.equal(res.status, 200);
    return res.body.activities;
  };

  const seen = [];
  const p1 = await page(); seen.push(...p1);
  // Delete one row already seen and one not yet seen.
  const seenVictim = p1[0].id;
  const unseenVictim = ids.find(id => !seen.some(r => r.id === id) && id !== ids[ids.length - 1]);
  await api().delete(`/api/running/activities/${seenVictim}`).set(auth(a));
  await api().delete(`/api/running/activities/${unseenVictim}`).set(auth(a));
  const p2 = await page(p1[p1.length - 1]); seen.push(...p2);
  const p3 = await page(p2[p2.length - 1]); seen.push(...p3);
  const p4 = p3.length ? await page(p3[p3.length - 1]) : [];
  assert.equal(p4.length, 0, 'no rows after the last page');

  const seenIds = seen.map(r => r.id);
  assert.equal(new Set(seenIds).size, seenIds.length, 'duplicates across pages');
  const expected = ids.filter(id => id !== unseenVictim);
  assert.deepEqual([...seenIds].sort((x, y) => x - y), expected.sort((x, y) => x - y), 'gap across pages');
  // Strictly ordered by (started_at DESC, id DESC)
  for (let i = 1; i < seen.length; i++) {
    const [p, c] = [seen[i - 1], seen[i]];
    const pt = new Date(p.started_at).getTime(), ct = new Date(c.started_at).getTime();
    assert.ok(pt > ct || (pt === ct && p.id > c.id), `order broken at ${i}`);
  }
});

test('pagination cursor can\'t reach another user\'s runs', async () => {
  const a = await makeUser(), b = await makeUser();
  await makeRun(a, { started_at: '2026-10-01T07:00:00Z' });
  const res = await api().get('/api/running/activities?before=2030-01-01T00:00:00Z&before_id=2147483647&limit=50').set(auth(b));
  assert.deepEqual(res.body.activities, []);
});

// ======================= pure functions =======================

test('unit: haversine (via pathLength) matches a known distance', () => {
  // 1° of latitude on the IUGG mean-radius sphere = 111,195 m
  assert.equal(_test.pathLength([[0, 0], [1, 0]]), 111195);
  // Tel Aviv (32.0853, 34.7818) → Jerusalem (31.7683, 35.2137): ~54 km great-circle
  const d = _test.pathLength([[32.0853, 34.7818], [31.7683, 35.2137]]);
  assert.ok(Math.abs(d - 54000) < 1000, `got ${d}`);
  assert.equal(_test.pathLength([[10, 10]]), 0);
  assert.equal(_test.pathLength([[10, 10], [10, 10]]), 0);
  // Crossing the antimeridian takes the short way
  assert.ok(_test.pathLength([[0, 179.9], [0, -179.9]]) < 25000);
});

test('unit: thin keeps both endpoints and the requested count', () => {
  const pts = Array.from({ length: 1000 }, (_, i) => [i, 0]);
  const t = _test.thin(pts, 60);
  assert.equal(t.length, 60);
  assert.deepEqual(t[0], pts[0]);
  assert.deepEqual(t[59], pts[999]);
  for (let i = 1; i < t.length; i++) assert.ok(t[i][0] > t[i - 1][0], 'monotonic, no repeats');
  assert.equal(_test.thin(pts.slice(0, 10), 60).length, 10, 'short lines untouched');
  assert.equal(_test.thin(null), null);
  assert.equal(_test.thin(undefined), null);
});

test('unit: parseLatLngs rounds to 6 decimals and enforces min/max', () => {
  assert.deepEqual(_test.parseLatLngs([[32.1234567891, 34.9876543219], ['1', '2']]), [[32.123457, 34.987654], [1, 2]]);
  assert.deepEqual(_test.parseLatLngs([[90, 180], [-90, -180]]), [[90, 180], [-90, -180]]);
  assert.equal(_test.parseLatLngs([[0, 0]]), null, 'min 2');
  assert.equal(_test.parseLatLngs([[0, 0], [0, 0], [0, 0]], { max: 2 }), null, 'max');
  assert.equal(_test.parseLatLngs([[0, 0], [90.0000001, 0]]), null);
  assert.equal(_test.parseLatLngs('[[0,0],[1,1]]'), null, 'strings are not arrays');
});

test('unit: validTz accepts IANA names and rejects junk', () => {
  for (const tz of ['UTC', 'Europe/London', 'Asia/Jerusalem', 'America/Argentina/Buenos_Aires']) assert.ok(_test.validTz(tz), tz);
  for (const tz of ['', null, 42, 'Not/AZone', "UTC'--", 'x'.repeat(65), ['UTC']]) assert.ok(!_test.validTz(tz), String(tz));
});

// ======================= rate limits (keep last: they exhaust the limiter) =======================

test('POST /api/running/* is rate-limited to 60/min',
  { todo: 'BUG: no express-rate-limit on /api/running/* (Security requirement 8); server.js:3317 / running.js:198,376 have no limiter' },
  async () => {
    const a = await makeUser();
    let limited = false;
    for (let i = 0; i < 61 && !limited; i++) {
      const res = await api().post('/api/running/activities').set(auth(a))
        .send({ ...RUN, started_at: new Date(Date.UTC(2026, 0, 1) + i * 36e5).toISOString() });
      if (res.status === 429) limited = true;
    }
    assert.ok(limited, 'expected a 429 by the 61st POST in a minute');
  });
