// Tests for runs done together, shared training plans and the yearly numbers: consent, privacy, ownership.
// Same throwaway-DB setup as running.test.js.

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


async function named(name, over = {}) {
  const r = await pool.query(`INSERT INTO users (name, email, password, public_fields) VALUES ($1, $2, 'x', $3) RETURNING id`,
    [name, `${Math.random()}@test.dev`, over.public_fields ?? 'name']);
  return r.rows[0].id;
}
async function addRun(user, over = {}) {
  const r = await pool.query(
    `INSERT INTO run_activities (user_id, title, started_at, distance_m, duration_s, elevation_gain_m, notes, geometry, source)
     VALUES ($1, 'Secret title', $2, $3, $4, 50, 'Secret notes', '[[31.7,35.2],[31.8,35.3]]', 'gpx') RETURNING id`,
    [user, over.at || '2026-12-20T06:00:00Z', over.m || 10000, over.s || 3000]);
  return r.rows[0].id;
}
const get = (u, p) => request(app).get(`/api/running${p}`).set(auth(u));
const post = (u, p, body = {}) => request(app).post(`/api/running${p}`).set(auth(u)).send(body);
const del = (u, p) => request(app).delete(`/api/running${p}`).set(auth(u));
const patch = (u, p, body) => request(app).patch(`/api/running${p}`).set(auth(u)).send(body);
const invites = async (u) => (await get(u, '/invites')).body;
async function linked() {
  const a = await named('Ann Lee'), b = await named('Ben Koz');
  const run = await addRun(a);
  assert.equal((await post(a, `/activities/${run}/together`, { user_id: b })).status, 201);
  const [inv] = (await invites(b)).runs;
  return { a, b, run, inv };
}

test('a run together needs a yes; accepting makes a copy without the map, notes or title', async () => {
  const { a, b, run, inv } = await linked();
  assert.equal(inv.from_name, 'Ann Lee');
  assert.doesNotMatch(JSON.stringify(inv), /Secret|31\.7/);
  let people = (await get(a, `/activities/${run}/together`)).body.people;
  assert.deepEqual([people[0].status, people[0].distance_m], ['pending', null]);
  const n = await pool.query(`SELECT title FROM notifications WHERE recipient_id = $1 AND type = 'run_together'`, [b]);
  assert.equal(n.rows[0].title, 'Ann Lee says you ran together');

  const { run_id } = (await post(b, `/invites/runs/${inv.id}`, { accept: true, tz: 'Asia/Jerusalem' })).body;
  const mine = (await get(b, `/activities/${run_id}`)).body.activity;
  assert.deepEqual([mine.title, mine.distance_m, mine.duration_s, mine.geometry, mine.notes], ['Morning Run', 10000, 3000, null, null]);

  // Different but still together: each changes only their own run.
  assert.equal((await patch(b, `/activities/${run_id}`, { distance_m: 8000, duration_s: 2700 })).status, 200);
  people = (await get(a, `/activities/${run}/together`)).body.people;
  assert.deepEqual([people[0].name, people[0].status, people[0].distance_m, people[0].duration_s], ['Ben Koz', 'accepted', 8000, 2700]);
  assert.equal((await get(a, `/activities/${run}`)).body.activity.distance_m, 10000);
  assert.equal((await get(b, `/activities/${run}`)).status, 404);
  assert.doesNotMatch(JSON.stringify((await get(b, `/activities/${run_id}/together`)).body), /Secret|31\.7/);
  assert.equal((await post(b, `/invites/runs/${inv.id}`, { accept: true })).status, 404);     // answered once
});

test('accepting can link my own run, offered by time; not someone else\'s', async () => {
  const { a, b, run } = await linked();
  const own = await addRun(b, { at: '2026-12-20T06:04:00Z', m: 9000 });
  await addRun(b, { at: '2026-12-21T06:00:00Z' });
  const [inv] = (await invites(b)).runs;
  assert.deepEqual(inv.matches.map(m => m.id), [own]);
  assert.equal((await post(b, `/invites/runs/${inv.id}`, { accept: true, run_id: run })).status, 404);
  assert.equal((await post(b, `/invites/runs/${inv.id}`, { accept: true, run_id: own })).body.run_id, own);
  assert.equal((await get(a, `/activities/${run}/together`)).body.people[0].distance_m, 9000);
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM run_activities WHERE user_id = $1`, [b])).rows[0].n, 2);
});

test('both inviting each other for the same run ends in one shared run', async () => {
  const { a, b, run } = await linked();
  const c = await named('Cat');
  const own = await addRun(b, { at: '2026-12-20T06:01:00Z' });
  await post(b, `/activities/${own}/together`, { user_id: a });
  await post(b, `/activities/${own}/together`, { user_id: c });
  const inv = (await invites(b)).runs[0];
  assert.equal((await post(b, `/invites/runs/${inv.id}`, { accept: true, run_id: own })).status, 200);
  assert.deepEqual((await invites(a)).runs, []);
  assert.equal((await invites(c)).runs.length, 1);
  assert.equal((await get(a, `/activities/${run}/together`)).body.people.filter(p => p.status === 'accepted').length, 1);
});

test('unchecking someone keeps their run; a no or leaving is final', async () => {
  const { a, b, run, inv } = await linked();
  const { run_id } = (await post(b, `/invites/runs/${inv.id}`, { accept: true })).body;
  assert.equal((await del(b, `/activities/${run_id}/together/${a}`)).status, 404);            // not theirs to remove
  assert.deepEqual((await del(a, `/activities/${run}/together/${b}`)).body.people, []);
  assert.equal((await get(b, `/activities/${run_id}`)).status, 200);
  assert.deepEqual((await get(b, `/activities/${run_id}/together`)).body.people, []);

  await post(a, `/activities/${run}/together`, { user_id: b });
  assert.equal((await post(b, `/invites/runs/${(await invites(b)).runs[0].id}`, { accept: false })).status, 200);
  const again = await post(a, `/activities/${run}/together`, { user_id: b });
  assert.deepEqual([again.status, again.body.code], [409, 'declined']);
  assert.deepEqual((await get(a, `/activities/${run}/together`)).body.people, []);
});

test('leaving works from my own run, and deleting a run takes it off', async () => {
  const { a, b, run, inv } = await linked();
  const c = await named('Cat');
  await post(a, `/activities/${run}/together`, { user_id: c });
  const mine = (await post(b, `/invites/runs/${inv.id}`, { accept: true })).body.run_id;
  assert.deepEqual((await get(b, `/activities/${mine}/together`)).body.people.map(p => p.name), ['Ann Lee']);   // Cat hasn't said yes
  const theirs = (await post(c, `/invites/runs/${inv.id}`, { accept: true })).body.run_id;
  assert.equal((await get(b, `/activities/${mine}/together`)).body.people.length, 2);
  await del(b, `/activities/${mine}/together/${b}`);
  await del(c, `/activities/${theirs}`);
  assert.deepEqual((await get(a, `/activities/${run}/together`)).body.people, []);
});

test('who can be invited: hidden members only when we already follow; strangers get the same 404', async () => {
  const a = await named('Ann'), hidden = await named('Hid', { public_fields: '' });
  const run = await addRun(a);
  const invite = (id) => post(a, `/activities/${run}/together`, { user_id: id });
  assert.deepEqual([(await invite(hidden)).body, (await invite(99999)).body], [{ error: 'Member not found' }, { error: 'Member not found' }]);
  assert.equal((await invite(a)).status, 404);
  for (const bad of [null, '1 OR 1=1', [1], -1, {}]) assert.equal((await invite(bad)).status, 404);
  await pool.query(`INSERT INTO user_follows (follower_id, following_id) VALUES ($1, $2)`, [hidden, a]);
  assert.equal((await invite(hidden)).status, 201);
  assert.equal((await invite(hidden)).body.code, 'already');
  const b = await named('Ben');
  assert.equal((await post(b, `/activities/${run}/together`, { user_id: a })).status, 404);  // not my run
  assert.equal((await request(app).get('/api/running/invites')).status, 401);
  assert.equal((await request(app).get('/api/running/invites').set(auth(1, 'studio'))).status, 403);
});

test('two taps on accept make one copy', async () => {
  const { b, inv } = await linked();
  const r = await Promise.all([1, 2, 3].map(() => post(b, `/invites/runs/${inv.id}`, { accept: true })));
  assert.deepEqual(r.map(x => x.status).sort(), [200, 404, 404]);
  assert.equal((await pool.query(`SELECT COUNT(*)::int AS n FROM run_activities WHERE user_id = $1`, [b])).rows[0].n, 1);
});

test('invitations are limited per hour', async () => {
  const a = await named('Ann'), run = await addRun(a);
  let last;
  for (let i = 0; i < 31; i++) last = await post(a, `/activities/${run}/together`, { user_id: 99999 });
  assert.equal(last.status, 429);
});

// ---------- plans ----------
const PLAN = {
  name: 'Half', start_date: '2026-12-14', days: [0, 2],
  weeks: [{ phase: '', note: '', sessions: [{ id: 'a1', type: 'easy', km: 10, slot: 0 }, { id: 'a2', type: 'long', km: 20, slot: 1 }, { id: 'a3', type: 'strength', min: 30, day: 5 }] }],
};
async function sharedPlan() {
  const a = await named('Ann'), b = await named('Ben');
  const { plan } = (await post(a, '/plans', PLAN)).body;
  const sent = await post(a, `/plans/${plan.id}/people`, { user_id: b });
  assert.equal(sent.status, 201);
  assert.deepEqual(sent.body.plan.people, [{ id: b, name: 'Ben', owner: false, status: 'pending' }]);
  return { a, b, id: plan.id };
}
const session = (plan, sid) => plan.weeks.flatMap(w => w.sessions).find(s => s.id === sid);
const planFor = async (u, id) => (await get(u, `/plans/${id}`)).body.plan;

test('a plan is shared only after a yes, and only the owner can change it', async () => {
  const { a, b, id } = await sharedPlan();
  assert.equal((await get(b, `/plans/${id}`)).status, 404);
  assert.deepEqual((await get(b, '/plans')).body, { plans: [], main_id: null });
  assert.equal((await invites(b)).plans[0].name, 'Half');
  assert.equal((await post(b, `/invites/plans/${id}`, { accept: true })).status, 200);
  const list = (await get(b, '/plans')).body;
  assert.deepEqual([list.main_id, list.plans[0].shared_by], [id, 'Ann']);
  const p = await planFor(b, id);
  assert.deepEqual([p.owned, p.people], [false, [{ id: a, name: 'Ann', owner: true, status: 'accepted' }]]);
  const put = await request(app).put(`/api/running/plans/${id}`).set(auth(b)).send({ ...PLAN, rev: p.rev, name: 'Mine now' });
  assert.deepEqual([put.status, put.body.code], [403, 'not_owner']);
  assert.equal((await del(b, `/plans/${id}`)).status, 403);
  const c = await named('Cat');
  assert.equal((await post(b, `/plans/${id}/people`, { user_id: c })).status, 403);
  for (const r of [await get(c, `/plans/${id}`), await patch(c, `/plans/${id}/sessions/a1`, { done: true }), await post(c, `/plans/${id}/main`), await del(c, `/plans/${id}/people/${b}`), await post(c, `/invites/plans/${id}`, { accept: true })]) assert.equal(r.status, 404);
});

test('each person has their own ticks, amounts and skips on a shared plan', async () => {
  const { a, b, id } = await sharedPlan();
  await post(b, `/invites/plans/${id}`, { accept: true });
  await addRun(a, { at: '2026-12-14T06:00:00Z', m: 10000 });
  const bens = await addRun(b, { at: '2026-12-14T06:00:00Z', m: 6000 });
  assert.equal(session(await planFor(b, id), 'a1').result, null);                 // 6 km isn't the planned 10
  let p = (await patch(b, `/plans/${id}/sessions/a1`, { mine: { km: 6 } })).body.plan;
  assert.deepEqual([session(p, 'a1').km, session(p, 'a1').mine, session(p, 'a1').result.run.id], [10, { km: 6, min: null }, bens]);
  await patch(b, `/plans/${id}/sessions/a2`, { mine: { skip: true } });
  await patch(b, `/plans/${id}/sessions/a3`, { done: true });

  p = await planFor(a, id);
  assert.deepEqual([session(p, 'a1').mine, session(p, 'a3').result, session(p, 'a2').mine], [undefined, null, undefined]);
  assert.deepEqual(session(p, 'a1').others, [{ id: b, done: true, mine: { km: 6, min: null } }]);
  assert.deepEqual(session(p, 'a2').others, [{ id: b, done: false, mine: { skip: true } }]);
  assert.doesNotMatch(JSON.stringify(p.weeks[0].sessions.map(s => s.others)), /run|distance/);
  // The owner saving the plan as the app sends it keeps Ben's part and doesn't mix it into the plan.
  const saved = await request(app).put(`/api/running/plans/${id}`).set(auth(a)).send(p);
  assert.equal(saved.status, 200);
  p = await planFor(b, id);
  assert.deepEqual([session(p, 'a1').km, session(p, 'a1').mine.km, session(p, 'a3').result], [10, 6, { by: 'you' }]);
  p = (await patch(b, `/plans/${id}/sessions/a1`, { mine: null })).body.plan;
  assert.equal(session(p, 'a1').mine, undefined);
  for (const mine of [{ km: -1 }, { km: 'x' }, {}, [], 'x', { skip: 'yes' }, { km: 501 }]) assert.equal((await patch(b, `/plans/${id}/sessions/a1`, { mine })).status, 400);
  assert.equal((await patch(b, `/plans/${id}/sessions/a3`, { mine: { km: 5 } })).status, 400);
});

test('ticks a member sends at once are all kept', async () => {
  const { b, id } = await sharedPlan();
  await post(b, `/invites/plans/${id}`, { accept: true });
  await Promise.all(['a1', 'a2', 'a3'].map(s => patch(b, `/plans/${id}/sessions/${s}`, { done: true })));
  assert.ok((await planFor(b, id)).weeks[0].sessions.every(s => s.result));
});

test('leaving and removing: access ends at once', async () => {
  const { a, b, id } = await sharedPlan();
  await post(b, `/invites/plans/${id}`, { accept: true });
  assert.equal((await del(b, `/plans/${id}/people/${a}`)).status, 403);
  assert.deepEqual((await del(b, `/plans/${id}/people/${b}`)).body, { plan: null });
  assert.equal((await get(b, `/plans/${id}`)).status, 404);
  assert.equal((await post(a, `/plans/${id}/people`, { user_id: b })).body.code, 'declined');
  const c = await named('Cat');
  await post(a, `/plans/${id}/people`, { user_id: c });
  await post(c, `/invites/plans/${id}`, { accept: true });
  assert.deepEqual((await del(a, `/plans/${id}/people/${c}`)).body.plan.people, []);
  assert.equal((await get(c, `/plans/${id}`)).status, 404);
});

// ---------- the year ----------
test('the year in numbers: local year, streaks, bests and the running partner', async () => {
  const { a, b, run, inv } = await linked();
  await post(b, `/invites/runs/${inv.id}`, { accept: true });
  await addRun(a, { at: '2025-12-31T22:30:00Z', m: 5000, s: 1500 });     // 1 January in Jerusalem
  await addRun(a, { at: '2025-06-01T05:00:00Z', m: 4000 });
  await addRun(a, { at: '2026-12-21T06:00:00Z', m: 21200, s: 7000 });
  const r = await get(a, '/wrapped/2026?tz=Asia/Jerusalem');
  assert.equal(r.status, 200);
  const y = r.body;
  assert.deepEqual([y.runs, y.distance_m, y.active_days, y.streak_days, y.streak_weeks], [3, 36200, 3, 2, 2]);
  assert.deepEqual([y.months_m[0], y.months_m[11], y.previous_m, y.longest.day], [5000, 31200, 4000, '2026-12-21']);
  assert.deepEqual(y.bests.map(x => x.key), ['5k', '10k', 'hm']);
  assert.deepEqual(y.together, { runs: 1, partner: { name: 'Ben', runs: 1 } });
  assert.doesNotMatch(JSON.stringify(y), /Secret|31\.7|Koz/);
  assert.equal((await get(a, '/wrapped/2026')).body.runs, 2);             // still 2025 in UTC
  assert.equal((await get(await named('New'), '/wrapped/2026')).body.runs, 0);
  for (const bad of ['1999', '2999', 'abc']) assert.equal((await get(a, `/wrapped/${bad}`)).status, 404);
  assert.equal((await request(app).get('/api/running/wrapped/2026')).status, 401);
  assert.ok(run);
});

test('streaks: gaps, repeats and week borders', () => {
  const { streaks } = require('../running-wrapped')._test;
  assert.deepEqual(streaks([]), { days: 0, weeks: 0 });
  assert.deepEqual(streaks(['2026-12-20', '2026-12-21']), { days: 2, weeks: 2 });        // Sunday, Monday
  assert.deepEqual(streaks(['2026-12-01', '2026-12-03', '2026-12-04', '2026-12-20']), { days: 2, weeks: 1 });
});
