// "What kind of mover are you?": a member's kinds (users.kinds). Strict input, only the member
// reads or changes them, nothing public shows them. Same throwaway-DB setup as security.test.js;
// run with `npm test` (files run one at a time). Signup is rate limited to 10 per hour, so most
// bad inputs are checked on the PATCH route and on parseKinds itself.

const ADMIN_URL = process.env.TEST_PG_ADMIN_URL || 'postgresql://localhost:5432/postgres';
const TEST_DB = 'fitflex_test';   // the name in CI's TEST_DATABASE_URL: another one is recreated but never used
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
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { parseKinds, KINDS } = require('../member-kinds');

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
  await schemaReady;
  await runningReady;
  await new Promise(r => setTimeout(r, 300));
  console.error = origErr;
});

after(async () => {
  await pool?.end();
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.end();
});

beforeEach(async () => {
  await pool.query('TRUNCATE group_members, groups, user_follows, users, studios RESTART IDENTITY CASCADE');
});

const tokenFor = (id, role) => jwt.sign({ id, role, email: `${role}${id}@test.dev` }, process.env.JWT_SECRET);
const auth = (id, role = 'user') => ({ Authorization: `Bearer ${tokenFor(id, role)}` });

async function makeUser(kinds = [], extra = {}) {
  const r = await pool.query(
    `INSERT INTO users (name, email, password, kinds, public_fields) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [extra.name || `Test Mover ${Math.random()}`, extra.email || `m${Math.random()}@test.dev`, extra.hash || 'x', kinds, 'name,bio,credits'],
  );
  return r.rows[0].id;
}
async function makeStudio() {
  const r = await pool.query(`INSERT INTO studios (name, email, password) VALUES ($1,$2,'x') RETURNING id`, [`s${Math.random()}`, `s${Math.random()}@test.dev`]);
  return r.rows[0].id;
}
const setKinds = (as, id, body, role = 'user') => request(app).patch(`/api/users/${id}/kinds`).set(auth(as, role)).send(body);
const rawPatch = (as, id, json) => request(app).patch(`/api/users/${id}/kinds`).set(auth(as)).set('Content-Type', 'application/json').send(json);
const stored = async (id) => (await pool.query('SELECT kinds FROM users WHERE id=$1', [id])).rows[0].kinds;

test('parseKinds: allowed ids only, at most 5, duplicates dropped, order kept', () => {
  assert.deepEqual(parseKinds([]), { kinds: [] });
  assert.deepEqual(parseKinds(['yoga', 'run', 'yoga']), { kinds: ['yoga', 'run'] });
  assert.deepEqual(parseKinds([...KINDS]), { kinds: KINDS });
  const bad = [undefined, null, 'yoga', 5, true, {}, { 0: 'yoga', length: 1 }, ['dance'], ['Yoga'], [' yoga'], [1], [null], [['yoga']],
    [{ toString: () => 'yoga' }], ['__proto__'], ['constructor'], ['toString'], ['hasOwnProperty'],
    ['run', 'yoga', 'shiatsu', 'pilates', 'lift', 'run']];
  for (const v of bad) assert.ok(parseKinds(v).error, `should refuse ${JSON.stringify(v)}`);
  assert.ok(parseKinds(JSON.parse('{"__proto__":["run"]}')).error);
});

test('the member sets, changes and clears their kinds', async () => {
  const u = await makeUser();
  let r = await setKinds(u, u, { kinds: ['pilates', 'run', 'pilates'] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { kinds: ['pilates', 'run'] });
  assert.deepEqual(await stored(u), ['pilates', 'run']);
  r = await setKinds(u, u, { kinds: [] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { kinds: [] });
  assert.deepEqual(await stored(u), []);
});

test('bad kinds on the PATCH are refused with 400 and change nothing', async () => {
  const u = await makeUser(['yoga']);
  for (const body of [{}, { kinds: null }, { kinds: 'yoga' }, { kinds: 3 }, { kinds: { yoga: true } }, { kinds: ['dance'] },
    { kinds: [7] }, { kinds: ['__proto__'] }, { kinds: ['run', 'yoga', 'shiatsu', 'pilates', 'lift', 'yoga'] }]) {
    assert.equal((await setKinds(u, u, body)).status, 400, JSON.stringify(body));
  }
  for (const json of ['{"kinds":{"__proto__":["run"]}}', '{"__proto__":{"kinds":["run"]}}', '{"kinds":{"0":"run","length":1}}', '["run"]']) {
    assert.equal((await rawPatch(u, u, json)).status, 400, json);
  }
  assert.deepEqual(await stored(u), ['yoga']);
});

test('only the member can change their kinds: not another member, a studio with the same id, or nobody', async () => {
  const u = await makeUser(['yoga']);
  const other = await makeUser();
  const studio = await makeStudio(); // same id space as users: studio 1 must not act as user 1
  assert.equal(studio, u);
  assert.equal((await setKinds(other, u, { kinds: ['lift'] })).status, 403);
  assert.equal((await setKinds(studio, u, { kinds: ['lift'] }, 'studio')).status, 403);
  assert.equal((await request(app).patch(`/api/users/${u}/kinds`).send({ kinds: ['lift'] })).status, 401);
  assert.equal((await request(app).patch('/api/users/abc/kinds').set(auth(u)).send({ kinds: [] })).status, 400);
  assert.deepEqual(await stored(u), ['yoga']);
  // and only they read them in settings
  assert.equal((await request(app).get(`/api/users/${u}/settings`).set(auth(other))).status, 403);
  const mine = await request(app).get(`/api/users/${u}/settings`).set(auth(u));
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.body.user.kinds, ['yoga']);
});

test('signup: optional kinds are stored and returned; bad kinds are refused; studios may not send kinds', async () => {
  let r = await request(app).post('/api/signup/user').send({ name: 'Test Mover One', email: 'one@test.dev', password: 'abcdefg1', kinds: ['shiatsu', 'yoga', 'shiatsu'] });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.user.kinds, ['shiatsu', 'yoga']);
  assert.deepEqual(await stored(r.body.user.id), ['shiatsu', 'yoga']);

  r = await request(app).post('/api/signup/user').send({ name: 'Test Mover Two', email: 'two@test.dev', password: 'abcdefg1' });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.user.kinds, []);

  r = await request(app).post('/api/signup/user').send({ name: 'Test Mover Three', email: 'three@test.dev', password: 'abcdefg1', kinds: ['run', 'yoga', 'shiatsu', 'pilates', 'lift', 'run'] });
  assert.equal(r.status, 400);
  r = await request(app).post('/api/signup/user').set('Content-Type', 'application/json')
    .send('{"name":"Test Mover Four","email":"four@test.dev","password":"abcdefg1","kinds":{"__proto__":["run"]}}');
  assert.equal(r.status, 400);
  const made = await pool.query("SELECT email FROM users WHERE email IN ('three@test.dev','four@test.dev')");
  assert.equal(made.rows.length, 0, 'a refused signup creates no account');

  r = await request(app).post('/api/signup/studio').send({ name: 'Test Studio', email: 'studio@test.dev', password: 'abcdefg1', kinds: ['yoga'] });
  assert.equal(r.status, 400);
  r = await request(app).post('/api/signup/studio').send({ name: 'Test Studio', email: 'studio@test.dev', password: 'abcdefg1' });
  assert.equal(r.status, 201);
  assert.equal('kinds' in r.body.user, false);
});

test('login returns the member their kinds; a studio login has none', async () => {
  const hash = await bcrypt.hash('abcdefg1', 4);
  await makeUser(['lift', 'run'], { email: 'lifter@test.dev', hash });
  let r = await request(app).post('/api/login').send({ email: 'lifter@test.dev', password: 'abcdefg1' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.user.kinds, ['lift', 'run']);

  await pool.query(`INSERT INTO studios (name, email, password) VALUES ('Test Studio', 'st@test.dev', $1)`, [hash]);
  r = await request(app).post('/api/login').send({ email: 'st@test.dev', password: 'abcdefg1' });
  assert.equal(r.status, 200);
  assert.equal('kinds' in r.body.user, false);
});

test('kinds never show on public or other-member responses', async () => {
  const secret = ['shiatsu', 'pilates'];
  const u = await makeUser(secret, { name: 'Test Private Mover' });
  const viewer = await makeUser();
  await pool.query(`UPDATE users SET running_prefs = jsonb_build_object('visibility', 'public') WHERE id=$1`, [u]);
  const g = await pool.query(`INSERT INTO groups (name, sport_type, city, description, creator_id) VALUES ('Test Group','running','Haifa','x',$1) RETURNING id`, [u]);
  const gid = g.rows[0].id;
  await pool.query(`INSERT INTO group_members (group_id, user_id, role) VALUES ($1,$2,'admin'), ($1,$3,'member')`, [gid, u, viewer]);
  await pool.query('INSERT INTO user_follows (follower_id, following_id) VALUES ($1,$2), ($2,$1)', [u, viewer]);

  const responses = [
    await request(app).get(`/api/users/${u}/profile`),
    await request(app).get(`/api/groups/${gid}`),
    await request(app).get(`/api/users/${viewer}/following`).set(auth(viewer)),
    await request(app).get(`/api/users/${viewer}/followers`).set(auth(viewer)),
    await request(app).get('/api/running/people').set(auth(viewer)),
    await request(app).get('/api/running/people?q=Private').set(auth(viewer)),
    await request(app).get(`/api/running/users/${u}?tz=UTC`).set(auth(viewer)),
  ];
  for (const r of responses) {
    assert.equal(r.status, 200, r.req.path);
    const text = JSON.stringify(r.body);
    assert.ok(text.includes('Test Private Mover'), `${r.req.path} should show the member (so the check means something)`);
    assert.ok(!text.includes('"kinds"') && !secret.some(k => text.includes(k)), `${r.req.path} leaks kinds: ${text}`);
  }
});
