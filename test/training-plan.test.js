// Tests for training plans: saving, ticking by the member's own runs, spreadsheets, and ownership.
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

async function makeUser() {
  const r = await pool.query(
    `INSERT INTO users (name, email, password) VALUES ($1,$2,'x') RETURNING id`,
    [`u${Math.random()}`, `u${Math.random()}@test.dev`]
  );
  return r.rows[0].id;
}


const ExcelJS = require('exceljs');
const yazl = require('yazl');
const { readPlanFile, writePlanFile, _test: { parseDate, sessionFromCell } } = require('../training-plan-excel');

const BASE = '/api/running/plans';
// Monday 2 Nov 2026; usual days Mon, Wed, Sat.
const plan = (over = {}) => ({
  name: 'Half marathon', start_date: '2026-11-02', days: [0, 2, 5],
  weeks: [
    { phase: 'Base', note: '', sessions: [
      { id: 'a', type: 'easy', km: 5, slot: 0 }, { id: 'b', type: 'tempo', km: 8, slot: 1 },
      { id: 'c', type: 'strength', min: 40, slot: null, day: 3 },
    ] },
    { phase: 'Base', sessions: [{ id: 'd', type: 'long', km: 12, slot: 2, day: 4, note: 'Friday this week' }] },
  ],
  ...over,
});
const create = async (u, over) => {
  const r = await request(app).post(BASE).set(auth(u)).send(plan(over));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.plan;
};
const addRun = async (u, at, m) => (await pool.query(
  `INSERT INTO run_activities (user_id, title, started_at, distance_m, duration_s) VALUES ($1,'Run',$2,$3,1800) RETURNING id`,
  [u, at, m])).rows[0].id;
const get = async (u, id, tz = 'Asia/Jerusalem') =>
  (await request(app).get(`${BASE}/${id}?tz=${tz}`).set(auth(u))).body.plan;
const session = (p, sid) => p.weeks.flatMap(w => w.sessions).find(s => s.id === sid);

test('a plan is saved with usual days, an exception and a non-running session', async () => {
  const u = await makeUser();
  const p = await create(u);
  assert.equal(session(p, 'a').date, '2026-11-02');
  assert.equal(session(p, 'b').date, '2026-11-04');
  assert.equal(session(p, 'd').date, '2026-11-13');           // Friday, not the usual Saturday
  assert.deepEqual([session(p, 'c').min, session(p, 'c').km], [40, null]);
  assert.equal(p.is_main, true);
  assert.equal(p.start_date, '2026-11-02');
});

test('weeks can start on a Sunday', async () => {
  const u = await makeUser();
  const p = await create(u, { start_date: '2026-11-01', days: [6, 0], weeks: [{ sessions: [{ id: 'a', type: 'easy', km: 3, slot: 0 }, { id: 'b', type: 'easy', km: 3, slot: 1 }] }] });
  assert.equal(session(p, 'a').date, '2026-11-01');
  assert.equal(session(p, 'b').date, '2026-11-02');
});

test('a run ticks the session of its local day, the closest distance first', async () => {
  const u = await makeUser();
  const p = await create(u);
  const run = await addRun(u, '2026-11-01T22:30:00Z', 5400);   // Monday 00:30 in Jerusalem
  await addRun(u, '2026-11-04T06:00:00Z', 2000);                // far too short for the 8 km tempo
  const got = await get(u, p.id);
  assert.deepEqual(session(got, 'a').result, { by: 'run', run: { id: run, distance_m: 5400 } });
  assert.equal(session(got, 'b').result, null);
  assert.equal(session(await get(u, p.id, 'UTC'), 'a').result, null);
});

test("one run never ticks two sessions, and another member's runs don't count", async () => {
  const u = await makeUser(), other = await makeUser();
  const p = await create(u, { weeks: [{ sessions: [{ id: 'a', type: 'easy', km: 5, slot: 0 }, { id: 'b', type: 'easy', km: 6, slot: null, day: 0 }] }] });
  await addRun(other, '2026-11-02T08:00:00Z', 5000);
  assert.equal(session(await get(u, p.id), 'a').result, null);
  await addRun(u, '2026-11-02T08:00:00Z', 6000);
  const got = await get(u, p.id);
  assert.equal(session(got, 'a').result, null);
  assert.equal(session(got, 'b').result.by, 'run');
});

test('a run never ticks a strength session; the member does', async () => {
  const u = await makeUser();
  const p = await create(u);
  await addRun(u, '2026-11-05T08:00:00Z', 5000);
  assert.equal(session(await get(u, p.id), 'c').result, null);
  const r = await request(app).patch(`${BASE}/${p.id}/sessions/c`).set(auth(u)).send({ done: true });
  assert.deepEqual(session(r.body.plan, 'c').result, { by: 'you' });
  const back = await request(app).patch(`${BASE}/${p.id}/sessions/c`).set(auth(u)).send({ done: false });
  assert.equal(session(back.body.plan, 'c').result, null);
});

test('a wrong run can be unlinked and stays unlinked after an edit', async () => {
  const u = await makeUser();
  const p = await create(u);
  const run = await addRun(u, '2026-11-02T08:00:00Z', 5000);
  const r = await request(app).patch(`${BASE}/${p.id}/sessions/a?tz=Asia/Jerusalem`).set(auth(u)).send({ unlink: run });
  assert.equal(session(r.body.plan, 'a').result, null);
  const saved = await request(app).put(`${BASE}/${p.id}?tz=Asia/Jerusalem`).set(auth(u)).send(r.body.plan);
  assert.equal(saved.status, 200);
  assert.equal(session(saved.body.plan, 'a').result, null);
});

test('saving over a newer version is refused', async () => {
  const u = await makeUser();
  const p = await create(u);
  await request(app).patch(`${BASE}/${p.id}/sessions/a`).set(auth(u)).send({ done: true });
  const r = await request(app).put(`${BASE}/${p.id}`).set(auth(u)).send(p);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'stale');
  assert.equal(session(await get(u, p.id), 'a').result.by, 'you');
});

test('ticks sent at the same moment are all kept', async () => {
  const u = await makeUser();
  const p = await create(u);
  await Promise.all(['a', 'b', 'c'].map(s => request(app).patch(`${BASE}/${p.id}/sessions/${s}`).set(auth(u)).send({ done: true })));
  const got = await get(u, p.id);
  for (const s of ['a', 'b', 'c']) assert.equal(session(got, s).result?.by, 'you', s);
});

test('the main plan: the first by default, then the chosen one, then a fallback when it is deleted', async () => {
  const u = await makeUser();
  const a = await create(u), b = await create(u, { name: 'Spring 10K' });
  const list = async () => (await request(app).get(BASE).set(auth(u))).body;
  assert.equal((await list()).main_id, a.id);
  await request(app).post(`${BASE}/${b.id}/main`).set(auth(u));
  assert.equal((await list()).main_id, b.id);
  const del = await request(app).delete(`${BASE}/${b.id}`).set(auth(u));
  assert.equal(del.body.main_id, a.id);
  assert.deepEqual((await list()).plans.map(p => [p.name, p.weeks]), [['Half marathon', 2]]);
});

test("other members, studios and visitors can't reach a plan", async () => {
  const u = await makeUser(), other = await makeUser();
  const p = await create(u);
  const calls = [['get', ''], ['put', ''], ['delete', ''], ['post', '/main'], ['patch', '/sessions/a'], ['get', '/export']];
  for (const [m, path] of calls) {
    const body = m === 'patch' ? { done: true } : p;
    const send = (h) => { const r = request(app)[m](`${BASE}/${p.id}${path}`).set(h); return m === 'get' ? r : r.send(body); };
    assert.equal((await send(auth(other))).status, 404, `${m} ${path} other`);
    assert.equal((await send(auth(u, 'studio'))).status, 403, `${m} ${path} studio`);
    assert.equal((await send({})).status, 401, `${m} ${path} visitor`);
  }
  assert.deepEqual((await request(app).get(BASE).set(auth(other))).body, { plans: [], main_id: null });
  assert.equal(session(await get(u, p.id), 'a').result, null);
});

test('deleting the account deletes its plans', async () => {
  const u = await makeUser();
  await create(u);
  await pool.query('DELETE FROM users WHERE id = $1', [u]);
  assert.equal((await pool.query('SELECT 1 FROM training_plans')).rowCount, 0);
});

test('invalid plans are refused', async () => {
  const u = await makeUser();
  const one = (s) => ({ weeks: [{ sessions: [s] }] });
  const bad = [
    { name: ' ' }, { start_date: '2026-11-03' }, { start_date: '2026-02-30' }, { start_date: 5 }, { days: [] }, { days: [7] }, { days: ['1'] },
    { weeks: [] }, { weeks: Array(61).fill({ sessions: [] }) }, { weeks: [null] }, { weeks: [{ sessions: Array(22).fill({ type: 'easy', slot: 0 }) }] },
    one({ type: 'nope', slot: 0 }), one({ type: 'easy', slot: 3 }), one({ type: 'easy' }), one({ type: 'easy', slot: 0, km: -1 }),
    one({ type: 'easy', slot: 0, km: '5' }), one({ type: 'easy', slot: 0, km: [5] }), one({ type: 'easy', slot: 0, day: 1.5 }), one(null),
  ];
  for (const over of bad) {
    const r = await request(app).post(BASE).set(auth(u)).send(plan(over));
    assert.equal(r.status, 400, JSON.stringify(over).slice(0, 80));
  }
});

test('unknown fields are dropped and repeated ids replaced', async () => {
  const u = await makeUser();
  const s = { id: 'x', type: 'easy', km: 5, slot: 0, evil: '<b>', result: { by: 'you' } };
  const p = await create(u, { weeks: [{ sessions: [s, s] }] });
  const [a, b] = p.weeks[0].sessions;
  assert.notEqual(a.id, b.id);
  assert.equal(a.evil, undefined);
  assert.equal(a.result, null);
});

test('a member can keep up to 30 plans', async () => {
  const u = await makeUser();
  await pool.query(`INSERT INTO training_plans (user_id, name, start_date, days, weeks) SELECT $1, 'p', '2026-11-02', '[0]', '[]' FROM generate_series(1, 30)`, [u]);
  assert.equal((await request(app).post(BASE).set(auth(u)).send(plan())).status, 409);
});

// ---------- spreadsheets ----------

async function sheet(rows, name = 'Plan') {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet(name).addRows(rows);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const NOW = new Date('2026-12-29T12:00:00Z');
const NUMBERED = [
  ['My plan → race'], ['Start: Oct 20, 2026'],
  ['Wk', 'Week of', 'Phase', 'Phase Focus', 'Run 1\nkm', 'Run 1 Type / Notes', 'Run 2\nkm', 'Run 2 Type / Notes', 'Run 3\nkm', 'Run 3 Type / Notes', 'Total\nkm', 'Weekly Goal'],
  [1, new Date('2026-10-20T00:00:00Z'), 'Base', 'x', 4, 'Easy Run', 0, 'Easy Run', 6.5, 'Long Run', 10.5, 'Take it easy'],
  [2, 'Oct 27', 'Base', 'x', 4, 'Easy Run', null, 'Tempo', null, 'Rest / Cross-train', 4, ''],
  [3, 'Nov 03', 'Taper', 'x', null, '—', 2, 'Strides', 10, 'Race Day — 10K!', 12, ''],
];

test('reads "Run 1 km / type" sheets below title rows', async () => {
  const [d] = await readPlanFile(await sheet(NUMBERED), 'My_plan.xlsx', NOW);
  assert.equal(d.name, 'My plan');
  assert.equal(d.start_date, '2026-10-19');                     // the Monday of that week
  assert.equal(d.guessed_days, true);
  assert.deepEqual(d.stats, { weeks: 3, sessions: 6, no_amount: 1 });
  assert.deepEqual(d.weeks.map(w => w.sessions.map(s => `${s.slot} ${s.type} ${s.km}`)),
    [['0 easy 4', '2 long 6.5'], ['0 easy 4', '1 tempo null'], ['1 strides 2', '2 race 10']]);
  assert.equal(d.weeks[0].note, 'Take it easy');
});

test('reads weekday columns, Sunday-first weeks and non-running days', async () => {
  const [d] = await readPlanFile(await sheet([
    ['Week', 'Dates', 'Sun', 'Mon', 'Wed', 'Fri/Sat (Long Run)', 'Weekly Total (km)'],
    [1, 'Dec 28 - Jan 03', 5, 'Soccer / 6x2min', '8 km tempo', 18, 31],
    [2, 'Jan 04 - Jan 10', 0, 'Rest', '45 min strength', '20', 20],
  ]), 'x.xlsx', NOW);
  assert.equal(d.start_date, '2026-12-27');
  assert.deepEqual(d.days, [6, 0, 2, 4]);
  assert.deepEqual(d.weeks[0].sessions.map(s => [s.type, s.km, s.min, s.note]),
    [['easy', 5, null, ''], ['soccer', null, null, 'Soccer / 6x2min'], ['tempo', 8, null, ''], ['long', 18, null, '']]);
  assert.deepEqual(d.weeks[1].sessions.map(s => [s.type, s.km, s.min]), [['strength', null, 45], ['long', 20, null]]);
});

test('reads CSV', async () => {
  const [d] = await readPlanFile(Buffer.from('Week,Week of,Mon,Thu\n1,02/11/2026,5,8 km easy\n2,09/11/2026,6,\n'), 'plan.csv', NOW);
  assert.equal(d.start_date, '2026-11-02');
  assert.deepEqual(d.weeks.map(w => w.sessions.map(s => s.km)), [[5, 8], [6]]);
});

test('an exported plan imports back the same', async () => {
  const src = {
    ...plan(), weeks: [
      ...plan().weeks.map(w => ({ phase: '', note: '', ...w, sessions: w.sessions.map(s => ({ km: null, min: null, day: null, note: '', ...s })) })),
      { phase: 'Rest', note: 'Nothing this week', sessions: [] },
    ],
  };
  const [d] = await readPlanFile(await writePlanFile(src), 'x.xlsx', NOW);
  const flat = (p) => p.weeks.map(w => [w.phase, w.note, ...w.sessions.map(s => [s.type, s.km, s.min, s.note, s.day ?? p.days[s.slot]].join('|')).sort()]);
  assert.equal(d.start_date, src.start_date);
  assert.deepEqual(flat(d), flat(src));
});

test('dates and cells: odd input gives nothing, not nonsense', () => {
  assert.equal(parseDate('31/02/2026'), null);
  assert.equal(parseDate('Marathon 12'), null);
  assert.deepEqual(parseDate('Start: Oct 20, 2026'), { y: 2026, m: 9, d: 20 });
  assert.deepEqual(parseDate('7 Sept'), { y: null, m: 8, d: 7 });
  assert.deepEqual(parseDate('Aug 13 -Aug 19'), { y: null, m: 7, d: 13 });
  for (const v of ['', 0, '0', 'Rest', '—', '— add from wk 9', 'Off']) assert.equal(sessionFromCell(v), null, String(v));
});

test('upload: a draft comes back and nothing is saved; an import can be posted as it is', async () => {
  const u = await makeUser();
  const r = await request(app).post(`${BASE}/parse`).set(auth(u)).attach('file', await sheet(NUMBERED), 'plan.xlsx');
  assert.equal(r.status, 200);
  assert.equal((await request(app).get(BASE).set(auth(u))).body.plans.length, 0);
  const saved = await request(app).post(BASE).set(auth(u)).send(r.body.drafts[0]);
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const file = await request(app).get(`${BASE}/${saved.body.plan.id}/export`).set(auth(u)).buffer().parse((res, cb) => {
    const parts = []; res.on('data', c => parts.push(c)); res.on('end', () => cb(null, Buffer.concat(parts)));
  });
  assert.equal((await readPlanFile(file.body, 'x.xlsx', NOW))[0].stats.sessions, 6);
});

test('upload: wrong, broken, empty, huge and bomb files are refused', async () => {
  const u = await makeUser();
  const send = (buf, name) => request(app).post(`${BASE}/parse`).set(auth(u)).attach('file', buf, name);
  assert.equal((await send(Buffer.from('x'), 'plan.xls')).body.code, 'file_type');
  assert.equal((await send(Buffer.from('not a zip'), 'plan.xlsx')).body.code, 'unreadable');
  assert.equal((await send(await sheet([['Name', 'Price'], ['Tea', 5]]), 'plan.xlsx')).body.code, 'no_plan');
  assert.equal((await send(Buffer.alloc(2 * 1024 * 1024 + 1), 'plan.xlsx')).status, 413);
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.alloc(60 * 1024 * 1024), 'xl/worksheets/sheet1.xml');
  zip.end();
  const parts = [];
  for await (const c of zip.outputStream) parts.push(c);
  assert.equal((await send(Buffer.concat(parts), 'plan.xlsx')).body.code, 'unreadable');
  assert.equal((await request(app).post(`${BASE}/parse`).attach('file', Buffer.from('x'), 'a.csv')).status, 401);
});
