// Sharing your running with others: private / friends (mutual follows) / public. Same throwaway-DB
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

async function makeUser(name = `u${Math.random()}`, publicFields = 'name') {
  const r = await pool.query(
    `INSERT INTO users (name, email, password, public_fields) VALUES ($1,$2,'x',$3) RETURNING id`,
    [name, `u${Math.random()}@test.dev`, publicFields]
  );
  return r.rows[0].id;
}
const setVis = (u, visibility) => request(app).patch('/api/running/prefs').set(auth(u)).send({ visibility });
const follow = (a, b) => pool.query('INSERT INTO user_follows (follower_id, following_id) VALUES ($1,$2)', [a, b]);
const LINE = [[32.08, 34.78], [32.085, 34.78], [32.09, 34.78]];
async function logRun(u) {
  const res = await request(app).post('/api/running/activities').set(auth(u)).send({
    title: 'Secret loop', started_at: new Date().toISOString(), duration_s: 600,
    geometry: LINE, notes: 'my home is at the start',
  });
  assert.equal(res.status, 201);
}
const view = (viewer, owner) => request(app).get(`/api/running/users/${owner}?tz=UTC`).set(auth(viewer));

test('visibility defaults to private and only accepts private / friends / public', async () => {
  const u = await makeUser();
  const p = await request(app).get('/api/running/prefs').set(auth(u));
  assert.equal(p.body.prefs.visibility, 'private');
  for (const bad of ['everyone', '', null, 1, ['public'], { $ne: 1 }]) {
    assert.equal((await setVis(u, bad)).status, 400, JSON.stringify(bad));
  }
  for (const ok of ['public', 'friends', 'private']) {
    const r = await setVis(u, ok);
    assert.equal(r.status, 200);
    assert.equal(r.body.prefs.visibility, ok);
  }
});

test('private: nobody else can see it, and it looks the same as a missing user', async () => {
  const [owner, other] = [await makeUser(), await makeUser()];
  await logRun(owner);
  await follow(owner, other); await follow(other, owner); // even mutual friends
  const r = await view(other, owner);
  assert.equal(r.status, 404);
  assert.deepEqual(r.body, (await view(other, 999999)).body);
  assert.equal((await view(owner, owner)).status, 200); // you can always see yourself
});

test('friends: only mutual follows see it; a one-way follower does not', async () => {
  const [owner, friend, fan, stranger] = [await makeUser(), await makeUser(), await makeUser(), await makeUser()];
  await setVis(owner, 'friends');
  await logRun(owner);
  await follow(owner, friend); await follow(friend, owner);
  await follow(fan, owner); // follows the owner, not followed back
  assert.equal((await view(friend, owner)).status, 200);
  assert.equal((await view(fan, owner)).status, 404);
  assert.equal((await view(stranger, owner)).status, 404);
  // unfollowing ends access straight away
  await request(app).delete(`/api/users/${friend}/follow`).set(auth(owner));
  assert.equal((await view(friend, owner)).status, 404);
});

test('public: any signed-in member sees it; signed-out visitors and studios do not', async () => {
  const [owner, other] = [await makeUser(), await makeUser()];
  await setVis(owner, 'public');
  await logRun(owner);
  assert.equal((await view(other, owner)).status, 200);
  assert.equal((await request(app).get(`/api/running/users/${owner}`)).status, 401);
  assert.equal((await request(app).get(`/api/running/users/${owner}`).set(auth(1, 'studio'))).status, 403);
});

test('a shared view never includes GPS geometry, notes, route names, goals or prefs', async () => {
  const [owner, other] = [await makeUser(), await makeUser()];
  await request(app).patch('/api/running/prefs').set(auth(owner)).send({ visibility: 'public', weekly_goal_km: 42 });
  await logRun(owner);
  const r = await view(other, owner);
  assert.equal(r.status, 200);
  assert.equal(r.body.recent.length, 1);
  assert.equal(r.body.recent[0].title, 'Secret loop');
  assert.ok(r.body.totals.all.distance_m > 1000);
  assert.equal(r.body.weekly.length, 12);
  const json = JSON.stringify(r.body);
  for (const leak of ['geometry', 'notes', 'home is', '32.08', 'route_name', 'route_id', 'weekly_goal', 'prefs', 'email', 'days']) {
    assert.ok(!json.includes(leak), `leaked ${leak}`);
  }
  assert.deepEqual(Object.keys(r.body.recent[0]).sort(), ['distance_m', 'duration_s', 'elevation_gain_m', 'id', 'started_at', 'title']);
});

test('people list: followers, following and public runners, with who you can view', async () => {
  const me = await makeUser('Me');
  const pub = await makeUser('Pub'), friend = await makeUser('Friend'), fan = await makeUser('Fan'), hidden = await makeUser('Hidden');
  await setVis(pub, 'public'); await setVis(friend, 'friends'); await setVis(fan, 'public');
  await follow(me, friend); await follow(friend, me); await follow(fan, me);
  const r = await request(app).get('/api/running/people').set(auth(me));
  assert.equal(r.status, 200);
  const by = Object.fromEntries(r.body.people.map(p => [p.name, p]));
  assert.deepEqual(Object.keys(by).sort(), ['Fan', 'Friend', 'Pub']); // not Hidden, not me
  assert.equal(by.Friend.can_view, true); assert.equal(by.Friend.i_follow, true); assert.equal(by.Friend.follows_me, true);
  assert.equal(by.Fan.follows_me, true); assert.equal(by.Fan.i_follow, false);
  assert.equal(by.Pub.can_view, true);
  assert.ok(!JSON.stringify(r.body).includes('@test.dev'));
  void hidden;
});

test('people search: by name, needs 2+ chars, escapes LIKE wildcards, honours a hidden name', async () => {
  const me = await makeUser('Me');
  await makeUser('Dana Runner'); await makeUser('Dan_Other'); await makeUser('Danny Hidden', 'bio');
  const q = async (s) => (await request(app).get('/api/running/people').query({ q: s }).set(auth(me))).body.people.map(p => p.name).sort();
  assert.deepEqual(await q('d'), []);
  assert.deepEqual(await q('dan'), ['Dan_Other', 'Dana Runner']);
  assert.deepEqual(await q('__'), []); // unescaped, this would match every name
  assert.deepEqual(await q('n_'), ['Dan_Other']); // literal underscore only
  assert.deepEqual(await q('%%'), []);
  const bad = await request(app).get('/api/running/people').query({ q: ['a', 'b'] }).set(auth(me));
  assert.equal(bad.status, 200);
});

test('follow: bad or unknown ids give 400/404 instead of a server error, and re-follow is quiet', async () => {
  const [a, b] = [await makeUser(), await makeUser()];
  assert.equal((await request(app).post('/api/users/abc/follow').set(auth(a))).status, 400);
  assert.equal((await request(app).post('/api/users/99999999999/follow').set(auth(a))).status, 400);
  assert.equal((await request(app).post('/api/users/999999/follow').set(auth(a))).status, 404);
  assert.equal((await request(app).post(`/api/users/${a}/follow`).set(auth(a))).status, 400);
  assert.equal((await request(app).post(`/api/users/${b}/follow`).set(auth(a))).status, 200);
  assert.equal((await request(app).post(`/api/users/${b}/follow`).set(auth(a))).status, 200);
  const n = await pool.query(`SELECT COUNT(*)::int AS n FROM notifications WHERE recipient_id=$1 AND type='follow'`, [b]);
  assert.equal(n.rows[0].n, 1);
});
