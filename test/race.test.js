// Home page race board (race.js): start tickets, lap checks, one post per lap, the public board
// (first name + last initial only) and who may post. Uses its own throwaway DB (fitflex_race_test).

const ADMIN_URL = process.env.TEST_PG_ADMIN_URL || 'postgresql://localhost:5432/postgres';
const TEST_DB = 'fitflex_race_test';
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
const { _test: { boardName, checkLap } } = require('../race');

let app, pool, raceReady, dana, omer, solo;
const auth = (id, role = 'user') => ({ Authorization: `Bearer ${jwt.sign({ id, role, email: `${role}${id}@test.dev` }, process.env.JWT_SECRET)}` });
const realNow = Date.now;
const later = (ms) => { Date.now = () => realNow() + ms; };
const splitsFor = (total) => [0.25, 0.5, 0.75, 1].map(f => Math.round(total * f));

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
  ({ app, pool, schemaReady, raceReady } = require('../server'));
  await schemaReady;
  await raceReady;
  await new Promise(r => setTimeout(r, 300));
  console.error = origErr;
});
after(async () => { Date.now = realNow; await pool?.end(); });

beforeEach(async () => {
  Date.now = realNow;
  raceReady.resetRateLimits();
  await pool.query('DELETE FROM race_results');
  await pool.query('DELETE FROM users');
  dana = (await pool.query(`INSERT INTO users (name, email, password) VALUES ('Dana Levi', 'dana@test.dev', 'x') RETURNING id`)).rows[0].id;
  omer = (await pool.query(`INSERT INTO users (name, email, password) VALUES ('Omer ben David', 'omer@test.dev', 'x') RETURNING id`)).rows[0].id;
  solo = (await pool.query(`INSERT INTO users (name, email, password) VALUES ('Yael', 'yael@test.dev', 'x') RETURNING id`)).rows[0].id;
});

// Start a race, let `wait` ms pass on the server clock, then post a lap of `time` ms.
async function race(uid, time, { wait = time + 3000, splits = splitsFor(time), token } = {}) {
  Date.now = realNow;
  const t = token || (await request(app).post('/api/race/start').set(auth(uid)).send({ course: 'track' })).body.token;
  later(wait);
  const res = await request(app).post('/api/race/finish').set(auth(uid)).send({ token: t, time_ms: time, splits });
  Date.now = realNow;
  return { res, token: t };
}

test('board names: first name and last initial only', () => {
  assert.equal(boardName('Dana Levi'), 'Dana L.');
  assert.equal(boardName('Omer ben David'), 'Omer D.');
  assert.equal(boardName('Yael'), 'Yael');
  assert.equal(boardName('  '), 'Runner');
  assert.equal(boardName('דנה לוי'), 'דנה ל.');
});

test('lap checks: floor per split and per lap, splits add up, not longer than the race', () => {
  const ok = { time_ms: 16000, splits: splitsFor(16000) };
  assert.equal(checkLap('track', ok, 20000), null);
  assert.match(checkLap('track', { time_ms: 9000, splits: splitsFor(9000) }, 20000), /range/);
  assert.match(checkLap('track', { time_ms: 16000, splits: [1000, 8000, 12000, 16000] }, 20000), /too fast/);
  assert.match(checkLap('track', { time_ms: 16000, splits: [4000, 8000, 12000, 15000] }, 20000), /add up/);
  assert.match(checkLap('track', { time_ms: 16000, splits: [4000, 8000, 12000] }, 20000), /splits/i);
  assert.match(checkLap('track', ok, 10000), /longer than the race/); // posted 3 s after starting
  assert.match(checkLap('track', { time_ms: '16000', splits: splitsFor(16000) }, 20000), /range/);
  assert.match(checkLap('track', { time_ms: [16000], splits: splitsFor(16000) }, 20000), /range/);
});

test('a member posts a lap; the board shows best per member, ranked, with nothing but name and time', async () => {
  assert.equal((await race(dana, 18000)).res.status, 200);
  const { res } = await race(dana, 15500);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { best_ms: 15500, rank: 1 });
  await race(omer, 16200);
  await race(solo, 21000);
  await race(dana, 17000); // slower than her best: doesn't change her row

  const b = await request(app).get('/api/race/board?course=track'); // no login needed
  assert.equal(b.status, 200);
  assert.deepEqual(b.body.board.map(r => [r.rank, r.name, r.time_ms]), [
    [1, 'Dana L.', 15500], [2, 'Omer D.', 16200], [3, 'Yael', 21000],
  ]);
  for (const row of b.body.board) assert.deepEqual(Object.keys(row).sort(), ['at', 'name', 'rank', 'time_ms']);
  assert.doesNotMatch(JSON.stringify(b.body), /@test\.dev|Levi|David/);

  const me = await request(app).get('/api/race/me?course=track').set(auth(omer));
  assert.deepEqual([me.body.best_ms, me.body.rank], [16200, 2]);
  const none = await request(app).get('/api/race/me').set(auth(omer + solo + dana));
  assert.deepEqual([none.body.best_ms, none.body.rank], [null, null]);
});

test('a ticket posts once, only for its owner, and only after the time has really passed', async () => {
  const { res, token } = await race(dana, 16000);
  assert.equal(res.status, 200);
  assert.equal((await race(dana, 16000, { token })).res.status, 409);

  const t2 = (await request(app).post('/api/race/start').set(auth(dana)).send({ course: 'track' })).body.token;
  assert.equal((await race(omer, 16000, { token: t2 })).res.status, 400); // someone else's ticket

  const quick = await race(omer, 16000, { wait: 5000 }); // claims a 16 s lap 5 s after starting
  assert.equal(quick.res.status, 400);
  assert.match(quick.res.body.error, /longer than the race/);

  const impossible = await race(omer, 9000);
  assert.equal(impossible.res.status, 400);

  later(11 * 60 * 1000); // tickets expire after 10 minutes
  const stale = await request(app).post('/api/race/finish').set(auth(dana)).send({ token: t2, time_ms: 16000, splits: splitsFor(16000) });
  assert.equal(stale.status, 400);
  Date.now = realNow;

  const forged = jwt.sign({ uid: omer, course: 'track', t0: Date.now() - 60000, n: 'x' }, process.env.JWT_SECRET);
  assert.equal((await race(omer, 16000, { token: forged })).res.status, 400); // signed with the login key, not the race key

  const board = await request(app).get('/api/race/board');
  assert.deepEqual(board.body.board.map(r => r.name), ['Dana L.']);
});

test('only members race for the board; bad input is refused', async () => {
  assert.equal((await request(app).post('/api/race/start').send({ course: 'track' })).status, 401);
  assert.equal((await request(app).post('/api/race/start').set(auth(dana, 'studio')).send({ course: 'track' })).status, 403);
  assert.equal((await request(app).post('/api/race/finish').set(auth(dana, 'studio')).send({})).status, 403);
  assert.equal((await request(app).get('/api/race/me').set(auth(dana, 'studio'))).status, 403);
  assert.equal((await request(app).post('/api/race/start').set(auth(dana)).send({ course: 'moon' })).status, 400);
  assert.equal((await request(app).post('/api/race/start').set(auth(dana)).send({ course: ['track'] })).status, 400);
  assert.equal((await request(app).post('/api/race/finish').set(auth(dana)).send({ token: 'nope', time_ms: 16000 })).status, 400);
  assert.equal((await request(app).get('/api/race/board?course=__proto__')).status, 400);
});

test('deleting a member removes their laps from the board', async () => {
  await race(dana, 16000);
  await pool.query('DELETE FROM users WHERE id = $1', [dana]);
  assert.deepEqual((await request(app).get('/api/race/board')).body.board, []);
});
