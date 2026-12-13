// Tests for the running feature (routes, runs, weekly stats). Same throwaway-DB
// setup as security.test.js; run with `npm test` (files run one at a time).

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

let runningReadyRef;
let app, pool;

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
  runningReadyRef = runningReady;
  await schemaReady;
  await runningReady;
  await new Promise(r => setTimeout(r, 300));
  console.error = origErr;
});

after(async () => { await pool?.end(); });

beforeEach(async () => {
  await pool.query('TRUNCATE run_activities, run_routes, users, studios RESTART IDENTITY CASCADE');
  runningReadyRef?.resetRateLimits?.();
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

// ~1.11 km due north along a meridian (0.01° latitude).
const LINE = [[32.08, 34.78], [32.085, 34.78], [32.09, 34.78]];

test('route distance is computed server-side from the geometry', async () => {
  const u = await makeUser();
  const res = await request(app).post('/api/running/routes').set(auth(u))
    .send({ name: 'Park loop', waypoints: [LINE[0], LINE[2]], geometry: LINE, distance_m: 999999 });
  assert.equal(res.status, 201);
  assert.ok(Math.abs(res.body.route.distance_m - 1112) < 5, `got ${res.body.route.distance_m}`);
  assert.deepEqual(res.body.route.geometry, LINE);
});

test('route without geometry falls back to straight lines between waypoints', async () => {
  const u = await makeUser();
  const res = await request(app).post('/api/running/routes').set(auth(u))
    .send({ name: 'Straight', waypoints: [LINE[0], LINE[2]], snap: false });
  assert.equal(res.status, 201);
  assert.equal(res.body.route.snap, false);
  assert.ok(res.body.route.distance_m > 1100);
});

test('invalid coordinates and missing names are rejected', async () => {
  const u = await makeUser();
  const bad = [
    { name: 'x', waypoints: [[0, 0]] },
    { name: 'x', waypoints: [[91, 0], [0, 0]] },
    { name: 'x', waypoints: [['a', 0], [0, 0]] },
    { name: '   ', waypoints: LINE },
  ];
  for (const body of bad) {
    const res = await request(app).post('/api/running/routes').set(auth(u)).send(body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
});

test('routes and runs are private to their owner', async () => {
  const a = await makeUser(), b = await makeUser();
  const route = (await request(app).post('/api/running/routes').set(auth(a)).send({ name: 'Mine', waypoints: LINE })).body.route;
  const run = (await request(app).post('/api/running/activities').set(auth(a))
    .send({ started_at: new Date().toISOString(), distance_m: 5000, duration_s: 1500 })).body.activity;

  assert.equal((await request(app).get(`/api/running/routes/${route.id}`).set(auth(b))).status, 404);
  assert.equal((await request(app).patch(`/api/running/routes/${route.id}`).set(auth(b)).send({ name: 'pwned' })).status, 404);
  assert.equal((await request(app).delete(`/api/running/routes/${route.id}`).set(auth(b))).status, 404);
  assert.equal((await request(app).delete(`/api/running/activities/${run.id}`).set(auth(b))).status, 404);
  assert.equal((await request(app).get('/api/running/routes').set(auth(b))).body.routes.length, 0);
  assert.equal((await request(app).get('/api/running/activities').set(auth(b))).body.activities.length, 0);
  // b can't attach a's route to their own run either
  const steal = await request(app).post('/api/running/activities').set(auth(b))
    .send({ started_at: new Date().toISOString(), duration_s: 600, route_id: route.id });
  assert.equal(steal.status, 400);
});

test('studios and anonymous callers are refused', async () => {
  const u = await makeUser();
  assert.equal((await request(app).get('/api/running/stats')).status, 401);
  assert.equal((await request(app).get('/api/running/stats').set(auth(u, 'studio'))).status, 403);
});

test('a run on a saved route inherits its distance and geometry', async () => {
  const u = await makeUser();
  const route = (await request(app).post('/api/running/routes').set(auth(u)).send({ name: 'R', waypoints: LINE })).body.route;
  const res = await request(app).post('/api/running/activities').set(auth(u))
    .send({ started_at: '2026-12-01T06:30:00Z', duration_s: 400, route_id: route.id });
  assert.equal(res.status, 201);
  assert.equal(res.body.activity.distance_m, route.distance_m);
  assert.equal(res.body.activity.source, 'route');
  assert.equal(res.body.activity.title, 'Morning Run');
  assert.deepEqual(res.body.activity.geometry, LINE);
});

test('run validation: future start, zero duration, absurd distance', async () => {
  const u = await makeUser();
  const base = { started_at: new Date().toISOString(), distance_m: 5000, duration_s: 1500 };
  const cases = [
    { ...base, started_at: new Date(Date.now() + 3 * 864e5).toISOString() },
    { ...base, duration_s: 0 },
    { ...base, distance_m: 5e9 },
    { ...base, started_at: 'nope' },
  ];
  for (const body of cases) {
    assert.equal((await request(app).post('/api/running/activities').set(auth(u)).send(body)).status, 400, JSON.stringify(body));
  }
});

test('weekly stats bucket by Monday-start week and zero-fill empty weeks', async () => {
  const u = await makeUser();
  const now = new Date();
  // Monday 00:00 UTC of the current week
  const monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - ((now.getUTCDay() + 6) % 7)));
  const at = (daysFromMonday, hour = 7) => new Date(monday.getTime() + daysFromMonday * 864e5 + hour * 36e5).toISOString();
  const runs = [
    { started_at: at(0), distance_m: 5000, duration_s: 1500 },          // this week
    { started_at: at(-1, 20), distance_m: 10000, duration_s: 3300 },    // last week (Sunday)
    { started_at: at(-7), distance_m: 8000, duration_s: 2400 },         // last week (Monday)
    { started_at: at(-21), distance_m: 21100, duration_s: 6600 },       // 3 weeks ago
  ].filter(r => new Date(r.started_at) <= now);
  for (const r of runs) {
    const res = await request(app).post('/api/running/activities').set(auth(u)).send(r);
    assert.equal(res.status, 201);
  }

  const res = await request(app).get('/api/running/stats?weeks=4&tz=UTC').set(auth(u));
  assert.equal(res.status, 200);
  const w = res.body.weekly;
  assert.equal(w.length, 4);
  assert.equal(w[3].week_start, monday.toISOString().slice(0, 10));
  assert.deepEqual(w.map(x => x.distance_m), [21100, 0, 18000, runs.length === 4 ? 5000 : 0]);
  assert.equal(w[2].runs, 2);
  assert.equal(res.body.this_week.days.length, 7);
  assert.equal(res.body.totals.all.runs, runs.length);
  assert.equal(res.body.totals.longest_m, 21100);
  assert.equal(res.body.totals.best_pace_s_per_km, 300); // 5000 m in 1500 s, or 8 km in 2400 s
});

test('timezone changes which week a late-Sunday run lands in', async () => {
  const u = await makeUser();
  const now = new Date();
  const monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - ((now.getUTCDay() + 6) % 7)));
  // Sunday 22:30 UTC = Monday 00:30 in Jerusalem (UTC+2 in winter)
  const lateSunday = new Date(monday.getTime() - 90 * 60 * 1000).toISOString();
  await request(app).post('/api/running/activities').set(auth(u)).send({ started_at: lateSunday, distance_m: 3000, duration_s: 900 });

  const utc = (await request(app).get('/api/running/stats?weeks=2&tz=UTC').set(auth(u))).body.weekly;
  assert.deepEqual(utc.map(x => x.distance_m), [3000, 0]);
  const jlm = (await request(app).get('/api/running/stats?weeks=2&tz=Asia/Jerusalem').set(auth(u))).body;
  assert.equal(jlm.tz, 'Asia/Jerusalem');
  assert.equal(jlm.weekly[1].distance_m, 3000);
  // a bogus tz quietly falls back to UTC rather than erroring
  assert.equal((await request(app).get('/api/running/stats?tz=Not/AZone').set(auth(u))).body.tz, 'UTC');
});

test('prefs: unit + weekly goal validate and persist', async () => {
  const u = await makeUser();
  assert.deepEqual((await request(app).get('/api/running/prefs').set(auth(u))).body.prefs, { unit: 'km', weekly_goal_km: null, visibility: 'private' });
  assert.equal((await request(app).patch('/api/running/prefs').set(auth(u)).send({ unit: 'furlongs' })).status, 400);
  const res = await request(app).patch('/api/running/prefs').set(auth(u)).send({ unit: 'mi', weekly_goal_km: 40 });
  assert.deepEqual(res.body.prefs, { unit: 'mi', weekly_goal_km: 40, visibility: 'private' });
  assert.equal((await request(app).get('/api/running/stats').set(auth(u))).body.prefs.unit, 'mi');
});

test('list endpoints thin long geometries for thumbnails', async () => {
  const u = await makeUser();
  const long = Array.from({ length: 500 }, (_, i) => [32 + i * 0.0001, 34.78]);
  await request(app).post('/api/running/routes').set(auth(u)).send({ name: 'Long', waypoints: [long[0], long[499]], geometry: long });
  const list = (await request(app).get('/api/running/routes').set(auth(u))).body.routes;
  assert.equal(list[0].geometry.length, 60);
  assert.equal(list[0].waypoints, undefined);
});

test('activity pagination has no gaps or duplicates when start times tie', async () => {
  const u = await makeUser();
  const t = '2026-11-01T07:00:00Z';
  for (let i = 0; i < 5; i++) {
    await request(app).post('/api/running/activities').set(auth(u)).send({ started_at: t, distance_m: 1000 + i, duration_s: 300 });
  }
  const seen = [];
  let q = '?limit=2';
  for (let page = 0; page < 5; page++) {
    const rows = (await request(app).get(`/api/running/activities${q}`).set(auth(u))).body.activities;
    if (!rows.length) break;
    seen.push(...rows.map(r => r.id));
    const last = rows[rows.length - 1];
    q = `?limit=2&before=${encodeURIComponent(last.started_at)}&before_id=${last.id}`;
  }
  assert.deepEqual(seen.sort(), [1, 2, 3, 4, 5]);
});

test('default run title uses the runner\'s local hour when tz is sent', async () => {
  const u = await makeUser();
  // 23:58 UTC = 01:58 in Jerusalem (winter) → Night; 05:30 UTC = 07:30 → Morning
  const a = await request(app).post('/api/running/activities').set(auth(u))
    .send({ started_at: '2026-12-01T05:30:00Z', distance_m: 5000, duration_s: 1500, tz: 'Asia/Jerusalem' });
  assert.equal(a.body.activity.title, 'Morning Run');
  const b = await request(app).post('/api/running/activities').set(auth(u))
    .send({ started_at: '2026-12-01T16:30:00Z', distance_m: 5000, duration_s: 1500, tz: 'Asia/Jerusalem' });
  assert.equal(b.body.activity.title, 'Evening Run');
});
