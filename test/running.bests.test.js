// Best efforts (running-bests.js): the fastest 400 m … marathon inside each run, the top 3 per
// distance all time and this year, period totals, and lazy recomputation when runs change.
// Uses its own throwaway DB (fitflex_bests_test).

const ADMIN_URL = process.env.TEST_PG_ADMIN_URL || 'postgresql://localhost:5432/postgres';
const TEST_DB = 'fitflex_bests_test';
process.env.DATABASE_URL = (() => { const u = new URL(ADMIN_URL); u.pathname = `/${TEST_DB}`; return u.toString(); })();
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
const { _test: { bestEfforts, wholeRunEfforts } } = require('../running-bests');

let app, pool, runningReady, me, other;
const auth = (id, role = 'user') => ({ Authorization: `Bearer ${jwt.sign({ id, role, email: `${role}${id}@test.dev` }, process.env.JWT_SECRET)}` });

// A stream for a run of `km` km: steady `pace` s/km, except `fast` = [fromKm, toKm, pace].
// One sample every `step` metres.
function stream(km, pace, { fast = null, step = 50 } = {}) {
  const t = [0], d = [0];
  for (let m = step; m <= km * 1000 + 1e-9; m += step) {
    const p = fast && m > fast[0] * 1000 && m <= fast[1] * 1000 ? fast[2] : pace;
    t.push(t[t.length - 1] + p * step / 1000);
    d.push(m);
  }
  return { t, d };
}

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
  let schemaReady;
  ({ app, pool, schemaReady, runningReady } = require('../server'));
  await schemaReady;
  await runningReady;
  await new Promise(r => setTimeout(r, 300));
  console.error = origErr;
});

after(async () => { await pool?.end(); });

beforeEach(async () => {
  await pool.query('TRUNCATE run_activities, users RESTART IDENTITY CASCADE');
  runningReady.resetRateLimits?.();
  me = (await pool.query(`INSERT INTO users (name, email, password) VALUES ('Me', 'me@test.dev', 'x') RETURNING id`)).rows[0].id;
  other = (await pool.query(`INSERT INTO users (name, email, password) VALUES ('Other', 'o@test.dev', 'x') RETURNING id`)).rows[0].id;
});

const addRun = async (user, { title = 'Run', km, duration_s, streams = null, at = new Date(), score = 0 }) =>
  (await pool.query(
    `INSERT INTO run_activities (user_id, title, started_at, distance_m, duration_s, details, data_score)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [user, title, at, Math.round(km * 1000), duration_s, streams ? { streams } : null, score])).rows[0].id;
const bests = (user = me) => request(app).get('/api/running/bests?tz=Asia/Jerusalem').set(auth(user));
const dist = (body, key) => body.distances.find(d => d.key === key);

// ---- finding efforts in one run ----

test('efforts: the fastest stretch inside a run, interpolated between samples', () => {
  // 10 km at 5:00/km with km 4–6 at 4:00/km.
  const { t, d } = stream(10, 300, { fast: [4, 6, 240] });
  const e = bestEfforts(t, d);
  assert.equal(e['1k'], 240);
  assert.equal(e['400m'], 96);
  assert.equal(e['1mi'], Math.round(1609.344 * 0.24), 'a mile fits inside the fast 2 km');
  assert.equal(e['5k'], 2 * 240 + 3 * 300);
  assert.equal(e['10k'], 2 * 240 + 8 * 300);
  assert.equal(e['15k'], undefined, 'a 10 km run has no 15 km effort');
  // A coarse stream (one sample per 130 m) gives the same 1 km time: the end is interpolated.
  const coarse = stream(10, 300, { fast: [4, 6, 240], step: 130 });
  assert.ok(Math.abs(bestEfforts(coarse.t, coarse.d)['1k'] - 240) <= 8, String(bestEfforts(coarse.t, coarse.d)['1k']));
});

test('efforts: a GPS jump is not a sprint; nulls and out-of-order samples are skipped', () => {
  const { t, d } = stream(3, 300);
  // At 1.5 km the GPS jumps 600 m forward in 1 s.
  const i = d.indexOf(1500);
  const jt = t.slice(0, i + 1).concat([t[i] + 1], t.slice(i + 1).map(x => x + 1));
  const jd = d.slice(0, i + 1).concat([d[i] + 600], d.slice(i + 1).map(x => x + 600));
  const e = bestEfforts(jt, jd);
  assert.equal(e['1k'], 300, 'still 5:00/km: no effort spans the jump');
  assert.equal(e['400m'], 120);
  const withNulls = bestEfforts([0, null, 60, 30, 120, 180, 240, 300], [0, 100, 200, 150, 400, 600, 800, 1000]);
  assert.equal(withNulls['1k'], 300);
  assert.deepEqual(bestEfforts(null, undefined), {});
});

test('whole-run efforts (no streams): only at the standard distance, up to 3% longer', () => {
  assert.deepEqual(wholeRunEfforts(5000, 1500), { '5k': 1500 });
  assert.deepEqual(wholeRunEfforts(5100, 1530), { '5k': 1500 }, 'scaled to 5 km at the same pace');
  assert.deepEqual(wholeRunEfforts(5200, 1560), {}, '4% over: not a 5 km');
  assert.deepEqual(wholeRunEfforts(42195, 3 * 3600), { fm: 10800 });
  assert.deepEqual(wholeRunEfforts(1000, 60), {}, '1:00/km is a typo, not a record');
});

// ---- the endpoint ----

test('top 3 per distance, all time and this year, each linked to its run', async () => {
  const lastYear = new Date(new Date().getFullYear() - 1, 5, 1);
  const old = await addRun(me, { title: 'Old PR', km: 5, duration_s: 1200, streams: stream(5, 240), at: lastYear });
  const day = (n) => new Date(Date.now() - n * 60e3); // distinct times, minutes apart (ties sort by date)
  const a = await addRun(me, { title: 'Tempo', km: 10, duration_s: 2700, streams: stream(10, 270), at: day(5) });
  const b = await addRun(me, { title: 'Easy', km: 6, duration_s: 1980, streams: stream(6, 330), at: day(4) });
  const c = await addRun(me, { title: 'Parkrun', km: 5, duration_s: 1350, at: day(3) }); // manual, no streams; ties a, run later
  await addRun(me, { title: 'Slow', km: 5, duration_s: 1800, streams: stream(5, 360) });
  await addRun(other, { title: 'Not mine', km: 5, duration_s: 900, streams: stream(5, 180) });

  const r = await bests();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const fiveK = dist(r.body, '5k');
  assert.deepEqual(fiveK.all_time.map(x => [x.activity_id, x.time_s]), [[old, 1200], [a, 1350], [c, 1350]]);
  assert.deepEqual(fiveK.ytd.map(x => x.activity_id), [a, c, b], 'last year\'s PR is not in this year');
  assert.equal(fiveK.all_time[0].title, 'Old PR');
  assert.ok(fiveK.all_time.every(x => x.activity_id !== undefined && x.started_at));
  assert.deepEqual(dist(r.body, '10k').all_time.map(x => x.activity_id), [a]);
  assert.deepEqual(dist(r.body, 'fm').all_time, []);
  assert.equal(r.body.distances.length, 9);

  assert.equal(r.body.totals.all.runs, 5);
  assert.equal(r.body.totals.ytd.runs, 4);
  assert.equal(r.body.totals.all.longest.activity_id, a);
  assert.equal(r.body.totals.ytd.distance_m, 26000);
});

test('efforts follow the runs: a deleted run drops out, a changed run is recomputed', async () => {
  const a = await addRun(me, { km: 5, duration_s: 1200, streams: stream(5, 240) });
  const b = await addRun(me, { km: 5, duration_s: 1500, streams: stream(5, 300) });
  assert.equal(dist((await bests()).body, '5k').all_time[0].activity_id, a);
  await pool.query('DELETE FROM run_activities WHERE id=$1', [a]);
  assert.deepEqual(dist((await bests()).body, '5k').all_time.map(x => x.activity_id), [b]);
  // A richer copy replaces b's data (new streams, higher data score): recomputed.
  await pool.query('UPDATE run_activities SET details=$2, data_score=5, duration_s=1100 WHERE id=$1', [b, { streams: stream(5, 220) }]);
  assert.equal(dist((await bests()).body, '5k').all_time[0].time_s, 1100);
});

test('bests are your own: members only, and other runners never get your run links', async () => {
  assert.equal((await request(app).get('/api/running/bests')).status, 401);
  assert.equal((await request(app).get('/api/running/bests').set(auth(1, 'studio'))).status, 403);
  const id = await addRun(me, { km: 12, duration_s: 3600 });
  await pool.query(`UPDATE users SET running_prefs='{"visibility":"public"}' WHERE id=$1`, [me]);
  const mine = await request(app).get('/api/running/stats').set(auth(me));
  assert.equal(mine.body.totals.longest_id, id);
  assert.equal(mine.body.totals.best_pace_id, id);
  const theirs = await request(app).get(`/api/running/users/${me}`).set(auth(other));
  assert.equal(theirs.status, 200, JSON.stringify(theirs.body));
  assert.equal(theirs.body.totals.longest_id, undefined);
  assert.equal(theirs.body.totals.best_pace_id, undefined);
});

test('efforts are moving time: a stop in the middle does not count', () => {
  const { t, d } = stream(5, 300);
  // A 10-minute stop at 2 km (same distance, the clock runs on).
  const i = d.indexOf(2000);
  const st = t.slice(0, i + 1).concat([t[i] + 600], t.slice(i + 1).map(x => x + 600));
  const sd = d.slice(0, i + 1).concat([2000], d.slice(i + 1));
  assert.equal(bestEfforts(st, sd)['5k'], 1500);
});

test('a one-second pause in the distance record (the watch, not a stop) still counts as running', () => {
  // 1 km at 5:00/km sampled every second, with the distance repeated every 20th second.
  const t = [], d = [];
  for (let s = 0, m = 0; s <= 400; s++) { t.push(s); d.push(m); if (s % 20 !== 19) m += 1000 / 300 * 20 / 19; }
  const e = bestEfforts(t, d);
  assert.ok(Math.abs(e['1k'] - 300) <= 2, String(e['1k']));
});
