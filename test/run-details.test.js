// Rich run data + "one run, one row" dedupe (keep the copy with more data). Same throwaway-DB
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
  const r = await pool.query(`INSERT INTO users (name, email, password) VALUES ('r', $1, 'x') RETURNING id`, [`u${Math.random()}@test.dev`]);
  return r.rows[0].id;
}
// eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed fixture names from this file, inside test/fixtures
const fixture = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', n));
const imp = (u, file) => request(app).post('/api/running/import').set(auth(u)).attach('file', fixture(file), file);
const runs = async (u) => (await pool.query('SELECT * FROM run_activities WHERE user_id=$1 ORDER BY id', [u])).rows;
const RICH_START = '2026-11-10T05:30:00.000Z';

test('a FIT import keeps everything the watch recorded, and the run page gets it', async () => {
  const u = await makeUser();
  const r = await imp(u, 'rich.fit');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.inserted, 1);
  const [row] = await runs(u);
  const det = (await request(app).get(`/api/running/activities/${row.id}`).set(auth(u))).body.activity;
  assert.equal(det.format, 'fit');
  assert.equal(det.details.device, 'Garmin Forerunner 965');
  const s = det.summary;
  assert.equal(s.avg_hr, 149); assert.equal(s.max_hr, 164);
  assert.equal(s.avg_cadence, 172);           // steps/min (FIT stores strides/min)
  assert.equal(s.avg_power, 264); assert.equal(s.calories, 389);
  assert.equal(s.elapsed_s, 1530); assert.equal(s.moving_s, 1500);
  assert.equal(s.training_effect, 3.2); assert.equal(s.anaerobic_effect, 1.1);
  assert.equal(s.avg_vertical_oscillation_mm, 84.2); assert.equal(s.avg_ground_contact_ms, 248); assert.equal(s.avg_stride_m, 1.15);
  assert.equal(det.details.laps.length, 2);
  assert.equal(det.details.laps[1].avg_hr, 156);
  const st = det.details.streams;
  for (const k of ['t', 'd', 'hr', 'cad', 'pwr', 'spd', 'alt', 'lat', 'lng']) assert.equal(st[k].length, st.t.length, k);
  assert.ok(st.t.length > 500 && st.t.length <= 1000);
  // the list stays light: summary only, no streams
  const list = (await request(app).get('/api/running/activities').set(auth(u))).body.activities;
  assert.equal(list[0].summary.avg_hr, 149);
  assert.equal(list[0].details, undefined);
});

test('the same run as GPX then FIT: one row, upgraded in place to the FIT data', async () => {
  const u = await makeUser();
  assert.equal((await imp(u, 'rich.gpx')).body.inserted, 1);
  const [before] = await runs(u);
  const r = await imp(u, 'rich.fit');
  assert.equal(r.body.inserted, 0);
  assert.equal(r.body.upgraded, 1);
  const rows = await runs(u);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, before.id);           // same run, same id
  assert.equal(rows[0].details.format, 'fit');
  assert.equal(rows[0].distance_m, 5000);        // the watch's distance, not the GPX estimate
  assert.ok(rows[0].data_score > before.data_score);
});

test('the same run as FIT then GPX: the poorer GPX is dropped', async () => {
  const u = await makeUser();
  await imp(u, 'rich.fit');
  const r = await imp(u, 'rich.gpx');
  assert.equal(r.body.duplicates, 1);
  assert.equal(r.body.upgraded, 0);
  const rows = await runs(u);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].details.format, 'fit');
});

test('a run logged by hand is upgraded by the watch file, keeping the title and notes the member wrote', async () => {
  const u = await makeUser();
  // logged 3 minutes off, rough distance: not within 60 s / 2 %, but the time windows overlap
  const manual = await request(app).post('/api/running/activities').set(auth(u)).send({
    title: 'Sunrise 5K with Dana', notes: 'felt great',
    started_at: new Date(Date.parse(RICH_START) + 180000).toISOString(), distance_m: 5200, duration_s: 1560,
  });
  assert.equal(manual.status, 201);
  const r = await imp(u, 'rich.fit');
  assert.equal(r.body.upgraded, 1);
  const [row] = await runs(u);
  assert.equal(row.id, manual.body.activity.id);
  assert.equal(row.title, 'Sunrise 5K with Dana');
  assert.equal(row.notes, 'felt great');
  assert.equal(row.distance_m, 5000);
  assert.equal(row.details.summary.avg_hr, 149);
});

test('an auto-named run takes the better copy\'s title; different runs the same day both stay', async () => {
  const u = await makeUser();
  await imp(u, 'rich.gpx');                          // title from the GPX: "Tel Aviv - Easy 5K"
  await request(app).post('/api/running/activities').set(auth(u)).send({   // an evening run, no overlap
    started_at: '2026-11-10T17:00:00.000Z', distance_m: 8000, duration_s: 2700,
  });
  await imp(u, 'rich.fit');
  const rows = await runs(u);
  assert.equal(rows.length, 2);
  const morning = rows.find(x => x.started_at.toISOString() === RICH_START);
  assert.equal(morning.details.format, 'fit');
  assert.equal(morning.title_custom, false);
});

test('details from a hostile file are clamped and capped, never stored raw', async () => {
  const { cleanDetails, dataScore } = require('../garmin/details');
  const n = 5000;
  const d = cleanDetails({
    format: 'evil', device: '<script>alert(1)</script>',
    summary: { avg_hr: 9999, max_hr: '170', calories: -5, training_effect: 'NaN', avg_cadence: 172, extra: 'x' },
    laps: Array.from({ length: 1000 }, () => ({ distance_m: 1000, duration_s: 300, avg_hr: 1e9, junk: { $ne: 1 } })),
    streams: { t: Array.from({ length: n }, (_, i) => i), hr: Array.from({ length: n }, () => 1e6), d: 'nope' },
  });
  assert.equal(d.format, undefined);
  assert.equal(d.device, undefined);
  assert.deepEqual(d.summary, { max_hr: 170, avg_cadence: 172 });
  assert.equal(d.laps.length, 300);
  assert.deepEqual(Object.keys(d.laps[0]).sort(), ['distance_m', 'duration_s']);
  assert.equal(d.streams.t.length, 1000);
  assert.equal(d.streams.hr, undefined);           // every value out of range → channel dropped
  assert.equal(d.streams.d, undefined);
  assert.equal(cleanDetails({ streams: { t: [5, 4, 3] } }), null);  // time going backwards → no streams
  assert.equal(cleanDetails('x'), null);
  assert.equal(dataScore(null), 0);
});

test('a member-set title survives; editing the title later marks it as theirs', async () => {
  const u = await makeUser();
  const m = await request(app).post('/api/running/activities').set(auth(u)).send({
    started_at: RICH_START, distance_m: 5000, duration_s: 1500,
  });
  assert.equal(m.body.activity.title.endsWith('Run'), true);
  await request(app).patch(`/api/running/activities/${m.body.activity.id}`).set(auth(u)).send({ title: 'Renamed' });
  await imp(u, 'rich.fit');
  const [row] = await runs(u);
  assert.equal(row.title, 'Renamed');
  assert.equal(row.details.format, 'fit');
});

test('another member\'s identical run is never matched or touched', async () => {
  const [a, b] = [await makeUser(), await makeUser()];
  await imp(a, 'rich.gpx');
  const r = await imp(b, 'rich.fit');
  assert.equal(r.body.inserted, 1);
  assert.equal((await runs(a))[0].details.format, 'gpx');
});
