// Edge cases for GET /api/running/stats: DST weeks, year boundaries, the weeks
// parameter, empty accounts, and best-pace rules. Same throwaway-DB setup as
// running.test.js. Runs are inserted straight into the DB so dates far in the
// past are easy; the API is only used for reading stats.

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

async function addRun(userId, startedAt, distance_m = 5000, duration_s = 1500) {
  await pool.query(
    `INSERT INTO run_activities (user_id, title, started_at, distance_m, duration_s) VALUES ($1,'r',$2,$3,$4)`,
    [userId, startedAt, distance_m, duration_s]
  );
}

async function stats(userId, qs = '') {
  const res = await request(app).get(`/api/running/stats${qs}`).set(auth(userId));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

const ymd = (d) => d.toISOString().slice(0, 10);
const DAY = 864e5;
// Monday (UTC date) of the week containing d
const mondayOf = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7)));
const bucket = (body, weekStart) => body.weekly.find(w => w.week_start === weekStart);

// ======================= weeks parameter =======================

test('weeks: 104 is honoured, 0 / negative / too big / junk fall back to 12', async () => {
  const u = await makeUser();
  assert.equal((await stats(u, '?weeks=104')).weekly.length, 104);
  assert.equal((await stats(u, '?weeks=1')).weekly.length, 1);
  for (const w of ['0', '-3', '105', '1000000', 'abc', '']) {
    assert.equal((await stats(u, `?weeks=${w}`)).weekly.length, 12, `weeks=${w}`);
  }
});

test('weekly buckets are consecutive Mondays, oldest first, ending this week', async () => {
  const u = await makeUser();
  for (const tz of ['UTC', 'Europe/London', 'Asia/Jerusalem', 'Pacific/Auckland', 'America/Los_Angeles']) {
    const body = await stats(u, `?weeks=104&tz=${encodeURIComponent(tz)}`);
    const starts = body.weekly.map(w => new Date(`${w.week_start}T00:00:00Z`));
    for (const s of starts) assert.equal(s.getUTCDay(), 1, `${tz}: ${ymd(s)} is not a Monday`);
    for (let i = 1; i < starts.length; i++) {
      assert.equal(starts[i] - starts[i - 1], 7 * DAY, `${tz}: gap between ${ymd(starts[i - 1])} and ${ymd(starts[i])}`);
    }
    // The last bucket is the current week in that timezone
    const todayInTz = new Date(new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date()) + 'T00:00:00Z');
    assert.equal(body.weekly.at(-1).week_start, ymd(mondayOf(todayInTz)), tz);
    assert.equal(body.this_week.days[0].date, ymd(mondayOf(todayInTz)), tz);
  }
});

// ======================= empty account =======================

test('a user with zero runs gets all zeros and null best pace / longest', async () => {
  const u = await makeUser();
  const body = await stats(u);
  assert.equal(body.weekly.length, 12);
  for (const w of body.weekly) assert.deepEqual({ ...w, week_start: undefined }, { week_start: undefined, distance_m: 0, duration_s: 0, elevation_gain_m: 0, runs: 0 });
  assert.equal(body.this_week.days.length, 7);
  assert.ok(body.this_week.days.every(d => d.distance_m === 0 && d.runs === 0));
  assert.deepEqual(body.totals, {
    month: { distance_m: 0, runs: 0 },
    ytd: { distance_m: 0, runs: 0 },
    all: { distance_m: 0, runs: 0 },
    longest_m: null,
    longest_id: null,
    best_pace_id: null,
    best_pace_s_per_km: null,
  });
  assert.equal(body.tz, 'UTC');
});

// ======================= best pace =======================

test('runs under 1 km are left out of best pace', async () => {
  const u = await makeUser();
  const now = new Date();
  await addRun(u, new Date(now - DAY), 900, 120);    // 133 s/km: fast, but a sprint
  await addRun(u, new Date(now - 2 * DAY), 999, 100);
  assert.equal((await stats(u)).totals.best_pace_s_per_km, null, 'only sub-1 km runs → null');
  await addRun(u, new Date(now - 3 * DAY), 5000, 1500); // 300 s/km
  await addRun(u, new Date(now - 4 * DAY), 1000, 290);  // exactly 1 km counts: 290 s/km
  const t = (await stats(u)).totals;
  assert.equal(t.best_pace_s_per_km, 290);
  assert.equal(t.longest_m, 5000);
  assert.equal(t.all.runs, 4);
});

test('totals: month / ytd / all-time split', async () => {
  const u = await makeUser();
  const now = new Date();
  const lastYear = new Date(Date.UTC(now.getUTCFullYear() - 1, 5, 15, 7));
  await addRun(u, lastYear, 10000, 3000);
  await addRun(u, new Date(now.getTime() - 60 * 1000), 3000, 900);
  const t = (await stats(u)).totals;
  assert.deepEqual(t.all, { distance_m: 13000, runs: 2 });
  assert.deepEqual(t.ytd, { distance_m: 3000, runs: 1 });
  assert.deepEqual(t.month, { distance_m: 3000, runs: 1 });
});

// ======================= DST =======================

// Last Sunday of March (UK clocks go forward at 01:00 UTC) in the most recent past year.
function lastUkSpringForward() {
  const now = new Date();
  for (let y = now.getUTCFullYear(); ; y--) {
    const d = new Date(Date.UTC(y, 2, 31));
    d.setUTCDate(31 - d.getUTCDay()); // back to Sunday
    if (d.getTime() + 2 * DAY < now.getTime()) return d;
  }
}

test('DST week (Europe/London, last Sunday of March) buckets by local time', async () => {
  const u = await makeUser();
  const sunday = lastUkSpringForward();                 // 00:00 UTC on the change day
  const monday = new Date(sunday.getTime() - 6 * DAY);  // start of that week
  const nextMonday = new Date(sunday.getTime() + DAY);
  const H = 36e5;
  await addRun(u, new Date(monday.getTime() + 0.5 * H), 1000);       // Mon 00:30 GMT          → week W
  await addRun(u, new Date(sunday.getTime() + 0.5 * H), 2000);       // Sun 00:30 GMT (pre-change) → W
  await addRun(u, new Date(sunday.getTime() + 22.5 * H), 4000);      // Sun 23:30 BST = 22:30 UTC  → W
  await addRun(u, new Date(sunday.getTime() + 23.5 * H), 8000);      // Mon 00:30 BST = 23:30 UTC  → W+1

  const london = await stats(u, '?weeks=104&tz=Europe/London');
  assert.equal(bucket(london, ymd(monday)).distance_m, 7000);
  assert.equal(bucket(london, ymd(monday)).runs, 3);
  assert.equal(bucket(london, ymd(nextMonday)).distance_m, 8000);

  const utc = await stats(u, '?weeks=104&tz=UTC');
  assert.equal(bucket(utc, ymd(monday)).distance_m, 15000, 'in UTC all four are the same week');
  assert.equal(bucket(utc, ymd(nextMonday)).distance_m, 0);
});

// ======================= year boundary =======================

// The most recent past New Year whose Jan 1 is not a Monday (so Dec 31 and Jan 1 share a week).
function recentNewYear() {
  const now = new Date();
  for (let y = now.getUTCFullYear(); ; y--) {
    const jan1 = new Date(Date.UTC(y, 0, 1));
    if (jan1.getTime() + DAY < now.getTime() && jan1.getUTCDay() !== 1) return jan1;
  }
}

test('a week spanning Dec 31 → Jan 1 keeps its runs in one bucket', async () => {
  const u = await makeUser();
  const jan1 = recentNewYear();
  const dec31 = new Date(jan1.getTime() - DAY);
  await addRun(u, new Date(dec31.getTime() + 12 * 36e5), 5000);
  await addRun(u, new Date(jan1.getTime() + 12 * 36e5), 6000);
  const body = await stats(u, '?weeks=104&tz=UTC');
  const w = bucket(body, ymd(mondayOf(jan1)));
  assert.ok(w, `no bucket for ${ymd(mondayOf(jan1))}`);
  assert.equal(w.distance_m, 11000);
  assert.equal(w.runs, 2);
  assert.equal(body.weekly.reduce((s, x) => s + x.runs, 0), 2, 'no run counted twice');
});

test('runs outside the requested window are not in the weekly series but are in all-time', async () => {
  const u = await makeUser();
  const monday = mondayOf(new Date());
  await addRun(u, new Date(monday.getTime() - 12 * 7 * DAY + 36e5), 4000); // 13th week back
  await addRun(u, new Date(monday.getTime() - 11 * 7 * DAY + 36e5), 3000); // 12th week back (oldest bucket)
  const body = await stats(u, '?weeks=12&tz=UTC');
  assert.equal(body.weekly.reduce((s, x) => s + x.distance_m, 0), 3000);
  assert.equal(body.weekly[0].distance_m, 3000);
  assert.equal(body.totals.all.distance_m, 7000);
});

// ======================= this week =======================

test('this_week days add up to this week\'s bucket', async () => {
  const u = await makeUser();
  const now = new Date();
  const monday = mondayOf(now);
  for (let d = 0; d < 7; d++) {
    const t = new Date(monday.getTime() + d * DAY + 6 * 36e5);
    if (t < now) await addRun(u, t, 1000 * (d + 1));
  }
  const body = await stats(u, '?tz=UTC');
  const daySum = body.this_week.days.reduce((s, d) => s + d.distance_m, 0);
  assert.equal(daySum, body.weekly.at(-1).distance_m);
  assert.equal(body.this_week.distance_m, body.weekly.at(-1).distance_m);
  assert.equal(body.this_week.days.reduce((s, d) => s + d.runs, 0), body.this_week.runs);
});

test('future-dated rows (clock skew, up to +24 h allowed) don\'t break the series', async () => {
  const u = await makeUser();
  await addRun(u, new Date(Date.now() + 20 * 36e5), 5000);
  const body = await stats(u, '?tz=UTC');
  assert.equal(body.weekly.length, 12);
  assert.equal(body.totals.all.runs, 1);
});
