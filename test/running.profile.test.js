// Route suggestions: the member's running profile + private heatmap (running-profile.js). Same
// throwaway-DB setup as security.test.js; run with `npm test` (files run one at a time).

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
const { _test: P } = require('../running-profile');

async function makeUser() {
  const r = await pool.query(`INSERT INTO users (name, email, password) VALUES ('r', $1, 'x') RETURNING id`, [`u${Math.random()}@test.dev`]);
  return r.rows[0].id;
}
// A straight east-west line from (lat, lng0) eastwards, `km` long, points every ~50 m.
const line = (lat, lng0, km) => Array.from({ length: Math.round(km * 20) + 1 }, (_, i) => [lat, lng0 + i * 0.000529]);
async function addRun(u, { geometry = null, km = 5, mins = 25, gain = null, daysAgo = 1 } = {}) {
  await pool.query(
    `INSERT INTO run_activities (user_id, title, started_at, distance_m, duration_s, elevation_gain_m, source, geometry)
     VALUES ($1, 'Run', NOW() - make_interval(days => $2), $3, $4, $5, 'gpx', $6)`,
    [u, daysAgo, Math.round(km * 1000), mins * 60, gain, geometry ? JSON.stringify(geometry) : null]);
}
const heat = (u, q = 'lat=32.1&lng=34.8') => request(app).get(`/api/running/heat?${q}`).set(auth(u));

test('runCells: a run counts once per cell, gaps are not painted, loops are detected', () => {
  const g = line(32.1, 34.8, 1);
  const cells = P.runCells(g);
  // 1 km east-west at ~28 m cells ≈ 36 cells, each once even though points revisit them
  assert.ok(cells.size >= 30 && cells.size <= 42, `cells ${cells.size}`);
  assert.equal(P.runCells([...g, ...g.slice().reverse()]).size, cells.size);
  // a 5 km jump (GPS gap) adds only the two end cells
  assert.equal(P.runCells([[32.1, 34.8], [32.1, 34.853]]).size, 2);
  assert.equal(P.isLoop([...g, ...g.slice().reverse()]), true);
  assert.equal(P.isLoop(g), false);
  assert.equal(P.runCells([[null, 1], 'x', [32.1, 34.8]]).size, 1);
});

test('heat: counts how many runs crossed each cell near the point, and rebuilds when runs change', async () => {
  const u = await makeUser();
  await addRun(u, { geometry: line(32.1, 34.8, 2) });
  await addRun(u, { geometry: line(32.1, 34.8, 1) });
  await addRun(u, { geometry: line(33.0, 35.5, 1) }); // far away: not returned
  let r = await heat(u, 'lat=32.1&lng=34.805&radius_m=3000');
  assert.equal(r.status, 200);
  assert.equal(r.body.runs_with_gps, 3);
  assert.deepEqual(r.body.cell, { lat: P.CELL_LAT, lng: P.CELL_LNG });
  const max = Math.max(...r.body.cells.map(c => c[2]));
  assert.equal(max, 2);
  assert.ok(r.body.cells.every(([cy]) => Math.abs(cy * P.CELL_LAT - 32.1) < 0.01));
  const before = r.body.cells.length;
  await addRun(u, { geometry: line(32.1, 34.8, 2) });
  r = await heat(u, 'lat=32.1&lng=34.805&radius_m=3000');
  assert.equal(Math.max(...r.body.cells.map(c => c[2])), 3);
  assert.equal(r.body.cells.length, before);
  // the old generation is gone
  const gens = await pool.query('SELECT DISTINCT gen FROM run_heat WHERE user_id=$1', [u]);
  assert.equal(gens.rows.length, 1);
});

test('heat and profile are private: only your own runs, members only, validated input', async () => {
  const a = await makeUser(), b = await makeUser();
  await addRun(a, { geometry: line(32.1, 34.8, 2) });
  const r = await heat(b);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.cells, []);
  assert.equal((await request(app).get('/api/running/heat?lat=32.1&lng=34.8')).status, 401);
  assert.equal((await heat(a, 'lat=x&lng=34.8')).status, 400);
  assert.equal((await heat(a, 'lng=34.8')).status, 400);
  assert.equal((await heat(a, 'lat=95&lng=34.8')).status, 400);
  const studio = await pool.query(`INSERT INTO studios (name, email, password) VALUES ('s', 's@test.dev', 'x') RETURNING id`).catch(() => null);
  if (studio) assert.equal((await heat(studio.rows[0].id, 'lat=32.1&lng=34.8').set(auth(studio.rows[0].id, 'studio'))).status, 403);
});

test('profile: usual distances, weekday habits, pace, climbing, loops and recent long runs', async () => {
  const u = await makeUser();
  const loop = [...line(32.1, 34.8, 2.5), ...line(32.1, 34.8, 2.5).reverse()];
  for (let i = 0; i < 12; i++) await addRun(u, { km: 5 + (i % 3), mins: 25 + (i % 3) * 5, gain: 20, daysAgo: i + 1, geometry: i < 4 ? loop : null });
  await addRun(u, { km: 16, mins: 90, daysAgo: 3 });
  await addRun(u, { km: 12, mins: 66, daysAgo: 40 });
  const r = await request(app).get('/api/running/profile?tz=Asia/Jerusalem').set(auth(u));
  assert.equal(r.status, 200);
  const p = r.body.profile;
  assert.equal(p.runs, 14);
  assert.equal(p.window_days, 180);
  assert.equal(p.distance_m.p50, 6000);
  assert.deepEqual(p.distance_m, { p25: 5250, p50: 6000, p75: 7000 }); // interpolated percentiles
  assert.ok(p.pace_s_per_km > 290 && p.pace_s_per_km < 360, `pace ${p.pace_s_per_km}`);
  assert.ok(p.gain_per_km_m > 2 && p.gain_per_km_m < 5);
  assert.equal(p.loop_share, 1);
  assert.equal(p.runs_with_gps, 4);
  assert.deepEqual(p.longest_m, { last_4_weeks: 16000, previous_4_weeks: 12000 });
  assert.ok(p.by_weekday.length >= 1 && p.by_weekday.every(d => d.dow >= 1 && d.dow <= 7));
  // bad tz falls back to UTC instead of failing
  assert.equal((await request(app).get('/api/running/profile?tz=Nope/Zone').set(auth(u))).status, 200);
});

test('profile with no runs is empty, not an error', async () => {
  const u = await makeUser();
  const r = await request(app).get('/api/running/profile').set(auth(u));
  assert.equal(r.status, 200);
  assert.equal(r.body.profile.runs, 0);
  assert.equal(r.body.profile.pace_s_per_km, null);
  assert.equal(r.body.profile.loop_share, null);
});
