// Input handling for the running API: default titles by timezone (incl. DST),
// strict number parsing through the API, and the per-member write rate limiter.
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

const LINE = [[32.08, 34.78], [32.085, 34.78], [32.09, 34.78]];
const RUN = { started_at: '2026-11-01T07:00:00Z', distance_m: 5000, duration_s: 1500 };
const DAY = 864e5;
const post = (u, body) => request(app).post('/api/running/activities').set(auth(u)).send({ ...RUN, ...body });

// ======================= default titles by timezone =======================

async function titleFor(u, started_at, tz) {
  const res = await post(u, { started_at, ...(tz === undefined ? {} : { tz }) });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.activity.title;
}

test('default title uses body.tz: Asia/Jerusalem 05:30Z is "Morning Run"', async () => {
  const u = await makeUser();
  assert.equal(await titleFor(u, '2026-11-02T05:30:00Z', 'Asia/Jerusalem'), 'Morning Run'); // 07:30 local
  // A case where UTC and local disagree: 03:30Z is Night in UTC, 05:30 Morning in Jerusalem (UTC+2)
  assert.equal(await titleFor(u, '2026-11-03T03:30:00Z', 'Asia/Jerusalem'), 'Morning Run');
  assert.equal(await titleFor(u, '2026-11-04T03:30:00Z'), 'Night Run');
  // 15:30Z is Afternoon in UTC but Evening (17:30) in Jerusalem
  assert.equal(await titleFor(u, '2026-11-05T15:30:00Z', 'Asia/Jerusalem'), 'Evening Run');
  // 17:30Z is Evening in UTC but Morning (06:30, UTC+13) in Auckland
  assert.equal(await titleFor(u, '2026-11-05T17:30:00Z', 'Pacific/Auckland'), 'Morning Run');
});

test('an invalid tz falls back to UTC with no 500', async () => {
  const u = await makeUser();
  for (const tz of ['Not/AZone', "UTC'; DROP TABLE run_activities;--", '', 'x'.repeat(1000), 123, ['Asia/Jerusalem'], { tz: 'UTC' }, null, true]) {
    // 03:30Z: Night in UTC, Morning in Jerusalem — a fallback to UTC must say Night
    const res = await post(u, { started_at: '2026-11-03T03:30:00Z', tz });
    assert.equal(res.status, 201, `tz=${JSON.stringify(tz).slice(0, 40)} → ${res.status}`);
    assert.equal(res.body.activity.title, 'Night Run', `tz=${JSON.stringify(tz).slice(0, 40)}`);
  }
  // A given title always wins over the tz-derived one
  assert.equal((await post(u, { title: 'Parkrun', tz: 'Asia/Jerusalem' })).body.activity.title, 'Parkrun');
});

// Most recent past last-Sunday-of-<month> (UK DST changes at 01:00 UTC).
function lastSunday(month) {
  const now = new Date();
  for (let y = now.getUTCFullYear(); ; y--) {
    const end = new Date(Date.UTC(y, month + 1, 0));
    const d = new Date(Date.UTC(y, month, end.getUTCDate() - end.getUTCDay()));
    if (d.getTime() + 2 * DAY < now.getTime()) return d;
  }
}

test('default title across the Europe/London DST change (spring forward and fall back)', async () => {
  const u = await makeUser();
  const H = 36e5;
  const spring = lastSunday(2).getTime(); // 00:00Z on the change day
  // 00:30Z → 00:30 GMT (before the change): Night
  assert.equal(await titleFor(u, new Date(spring + 0.5 * H).toISOString(), 'Europe/London'), 'Night Run');
  // 04:30Z → 05:30 BST (after the change): Morning — but still Night in UTC
  assert.equal(await titleFor(u, new Date(spring + 4.5 * H).toISOString(), 'Europe/London'), 'Morning Run');
  assert.equal(await titleFor(u, new Date(spring + 4.5 * H + 60e3).toISOString(), 'UTC'), 'Night Run');
  // 20:30Z on the change day → 21:30 BST: Night (Evening in UTC)
  assert.equal(await titleFor(u, new Date(spring + 20.5 * H).toISOString(), 'Europe/London'), 'Night Run');

  const autumn = lastSunday(9).getTime();
  // Day before fall-back, 04:30Z → 05:30 BST: Morning; the day itself, 04:30Z → 04:30 GMT: Night
  assert.equal(await titleFor(u, new Date(autumn - DAY + 4.5 * H).toISOString(), 'Europe/London'), 'Morning Run');
  assert.equal(await titleFor(u, new Date(autumn + 4.5 * H).toISOString(), 'Europe/London'), 'Night Run');
});

// ======================= strictNum through the API =======================

test('strictNum: plain numeric strings are accepted', async () => {
  const u = await makeUser();
  const res = await post(u, { distance_m: '5000', duration_s: '1500', elevation_gain_m: '42' });
  assert.equal(res.status, 201);
  assert.equal(res.body.activity.distance_m, 5000);
  assert.equal(res.body.activity.duration_s, 1500);
  assert.equal(res.body.activity.elevation_gain_m, 42);
  // numeric strings in coordinates too
  const route = await request(app).post('/api/running/routes').set(auth(u))
    .send({ name: 'x', waypoints: [['32.08', '34.78'], ['32.09', '34.78']] });
  assert.equal(route.status, 201);
  assert.deepEqual(route.body.route.waypoints, [[32.08, 34.78], [32.09, 34.78]]);
  // weekly goal
  const prefs = await request(app).patch('/api/running/prefs').set(auth(u)).send({ weekly_goal_km: '40' });
  assert.equal(prefs.status, 200);
  assert.equal(prefs.body.prefs.weekly_goal_km, 40);
});

test('strictNum: " 5000 " and "5e3" are handled; "1e400" is rejected', async () => {
  const u = await makeUser();
  for (const v of [' 5000 ', '5e3', '5E3', '5000.0', '+5000']) {
    const res = await post(u, { distance_m: v });
    assert.equal(res.status, 201, `distance_m=${JSON.stringify(v)} → ${res.status}`);
    assert.equal(res.body.activity.distance_m, 5000, JSON.stringify(v));
  }
  assert.equal((await post(u, { distance_m: '1e400' })).status, 400);
  assert.equal((await post(u, { distance_m: 1e308 })).status, 400); // finite but out of range
  // trim() also strips Unicode spaces (NBSP), consistent with ' 5000 ' being accepted
  assert.equal((await post(u, { distance_m: ' 5000' })).status, 201);
});

test('strictNum: "1-2", "0x10", "Infinity", 40-digit strings and other junk are rejected', async () => {
  const u = await makeUser();
  const bad = ['1-2', '0x10', '0b101', '0o17', 'Infinity', '-Infinity', 'NaN', '1'.repeat(40), '5000abc', '5 000',
    '5,000', '١٢٣', '', '   ', '.', 'e', '--5', '1e', [5000], [], true, false, {}];
  for (const v of bad) {
    const res = await post(u, { distance_m: v });
    assert.equal(res.status, 400, `distance_m=${JSON.stringify(v)} → ${res.status}`);
  }
  for (const v of ['1-2', '0x10', 'Infinity', '1'.repeat(40)]) {
    assert.equal((await post(u, { duration_s: v })).status, 400, `duration_s=${v}`);
    assert.equal((await request(app).post('/api/running/routes').set(auth(u))
      .send({ name: 'x', waypoints: [[v, 34.78], [32.09, 34.78]] })).status, 400, `lat=${v}`);
    assert.equal((await request(app).patch('/api/running/prefs').set(auth(u)).send({ weekly_goal_km: v })).status, 400, `goal=${v}`);
  }
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM run_activities')).rows[0].n, 0);
});

test('strictNum in query params: junk falls back or 400s, never 500', async () => {
  const u = await makeUser();
  for (const v of ['1-2', '0x10', 'Infinity', '1'.repeat(40), '5e1', ' 5 ']) {
    const q = encodeURIComponent(v);
    assert.equal((await request(app).get(`/api/running/stats?weeks=${q}`).set(auth(u))).status, 200, `weeks=${v}`);
    const list = await request(app).get(`/api/running/activities?limit=${q}`).set(auth(u));
    assert.equal(list.status, 200, `limit=${v}`);
    const cur = await request(app).get(`/api/running/activities?before=2026-01-01T00:00:00Z&before_id=${q}`).set(auth(u));
    assert.ok([200, 400].includes(cur.status), `before_id=${v} → ${cur.status}`);
  }
  // weeks="5e1" is a valid 50
  assert.equal((await request(app).get('/api/running/stats?weeks=5e1').set(auth(u))).body.weekly.length, 50);
});

// ======================= rate limiter =======================

test('GET routes are never rate-limited', async () => {
  const u = await makeUser();
  for (let i = 0; i < 75; i++) {
    const url = ['/api/running/activities', '/api/running/routes', '/api/running/stats', '/api/running/prefs'][i % 4];
    assert.equal((await request(app).get(url).set(auth(u))).status, 200, `GET #${i + 1} ${url}`);
  }
  // ...and they don't use up the write budget
  assert.equal((await post(u, {})).status, 201);
});

test('POST, PATCH and DELETE share one 60/min budget', async () => {
  const u = await makeUser();
  const ids = [];
  for (let i = 0; i < 30; i++) {
    const res = await post(u, { started_at: new Date(Date.UTC(2026, 0, 1) + i * 36e5).toISOString() });
    assert.equal(res.status, 201, `POST #${i + 1}`);
    ids.push(res.body.activity.id);
  }
  for (let i = 0; i < 20; i++) {
    assert.equal((await request(app).patch(`/api/running/activities/${ids[i]}`).set(auth(u)).send({ title: `t${i}` })).status, 200, `PATCH #${i + 1}`);
  }
  for (let i = 0; i < 9; i++) {
    assert.equal((await request(app).delete(`/api/running/activities/${ids[29 - i]}`).set(auth(u))).status, 200, `DELETE #${i + 1}`);
  }
  assert.equal((await request(app).patch('/api/running/prefs').set(auth(u)).send({ unit: 'mi' })).status, 200, 'write #60');
  // 61st write of any kind is refused, and it did nothing
  const del = await request(app).delete(`/api/running/activities/${ids[0]}`).set(auth(u));
  assert.equal(del.status, 429);
  assert.ok(await pool.query('SELECT 1 FROM run_activities WHERE id=$1', [ids[0]]).then(r => r.rows[0]), 'row survives a 429');
  assert.equal((await request(app).post('/api/running/routes').set(auth(u)).send({ name: 'x', waypoints: LINE })).status, 429);
  assert.equal((await request(app).patch('/api/running/prefs').set(auth(u)).send({ unit: 'km' })).status, 429);
  // reads still work
  assert.equal((await request(app).get('/api/running/activities').set(auth(u))).status, 200);
});

test('two users don\'t share a counter; refused callers don\'t spend anyone\'s budget', async () => {
  const a = await makeUser(), b = await makeUser();
  // Anonymous and studio requests are refused before the limiter (and studio id == a's id)
  for (let i = 0; i < 70; i++) {
    assert.equal((await request(app).post('/api/running/activities').send(RUN)).status, 401);
    assert.equal((await request(app).post('/api/running/activities').set(auth(a, 'studio')).send(RUN)).status, 403);
  }
  for (let i = 0; i < 60; i++) {
    assert.equal((await post(a, { started_at: new Date(Date.UTC(2026, 0, 1) + i * 36e5).toISOString() })).status, 201, `a #${i + 1}`);
  }
  assert.equal((await post(a, {})).status, 429);
  assert.equal((await post(b, {})).status, 201, 'b has its own budget');
});

test('a 429 carries the standard RateLimit headers and a JSON error', async () => {
  const u = await makeUser();
  let res;
  for (let i = 0; i < 61; i++) {
    res = await post(u, { started_at: new Date(Date.UTC(2026, 0, 1) + i * 36e5).toISOString() });
  }
  assert.equal(res.status, 429);
  assert.equal(res.headers['ratelimit-limit'], '60');
  assert.equal(res.headers['ratelimit-remaining'], '0');
  const reset = Number(res.headers['ratelimit-reset']);
  assert.ok(reset > 0 && reset <= 60, `ratelimit-reset=${res.headers['ratelimit-reset']}`);
  assert.ok(res.headers['ratelimit-policy']?.startsWith('60;w=60'), `policy=${res.headers['ratelimit-policy']}`);
  assert.ok(Number(res.headers['retry-after']) > 0, 'Retry-After');
  assert.equal(res.headers['x-ratelimit-limit'], undefined, 'legacy headers off');
  assert.match(res.headers['content-type'], /json/);
  assert.ok(typeof res.body.error === 'string' && res.body.error.length > 0);
  // Successful writes advertise the remaining budget too
  runningReadyRef.resetRateLimits();
  const ok = await post(u, { started_at: '2025-06-01T07:00:00Z' });
  assert.equal(ok.headers['ratelimit-remaining'], '59');
});
