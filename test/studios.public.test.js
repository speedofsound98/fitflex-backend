// Name-based studio pages, Hebrew fields and services (studio-public.js).
// Needs a local Postgres; creates (and drops) a throwaway `fitflex_test` DB.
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

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { slugify, validSlug, cleanPublicFields } = require('../studio-public');

let app, pool, laurence, naomie;

const auth = (id, role) => ({
  Authorization: `Bearer ${jwt.sign({ id, role, email: `${role}${id}@test.dev` }, process.env.JWT_SECRET)}`,
});

before(async () => {
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await db.query(fs.readFileSync(path.join(__dirname, '..', 'schema', 'fitflex_schema.sql'), 'utf8'));
  // Existing studios from before slugs existed: the migration must give them one.
  laurence = (await db.query(`INSERT INTO studios (name, email, password, location) VALUES ('Laurence Berman', 'l@test.dev', 'x', 'Efraim 2, Jerusalem') RETURNING id`)).rows[0].id;
  naomie = (await db.query(`INSERT INTO studios (name, email, password) VALUES ('Naomie''s Studio', 'n@test.dev', 'x') RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO studios (name, email, password) VALUES ('סטודיו שקט', 'h@test.dev', 'x')`);
  await db.end();

  const origErr = console.error;
  console.error = () => {};
  let studioReady, schemaReady;
  ({ app, pool, schemaReady, studioReady } = require('../server'));
  await schemaReady;
  await studioReady;
  await new Promise(r => setTimeout(r, 300));
  console.error = origErr;
});

after(async () => { await pool?.end(); });

test('slugify and validSlug', () => {
  assert.equal(slugify('Laurence Berman'), 'laurence-berman');
  assert.equal(slugify("Naomie's Studio"), 'naomie-s-studio');
  assert.equal(slugify('Café  Élan!'), 'cafe-elan');
  assert.equal(slugify('סטודיו שקט'), '');
  assert.ok(validSlug('laurence-berman'));
  assert.ok(!validSlug('123'), 'all digits would clash with old numeric addresses');
  assert.ok(!validSlug('ab'));
  assert.ok(!validSlug('Bad Slug'));
  assert.ok(!validSlug('-x-y'));
});

test('existing studios get slugs from their names; Hebrew-only names get studio-<id>', async () => {
  const r = await pool.query('SELECT name, slug FROM studios ORDER BY id');
  assert.deepEqual(r.rows.map(x => x.slug), ['laurence-berman', 'naomie-s-studio', 'studio-3']);
});

test('a studio page resolves by slug, by old numeric id, case-insensitively', async () => {
  const bySlug = await request(app).get('/api/studio-pages/laurence-berman');
  assert.equal(bySlug.status, 200);
  assert.equal(bySlug.body.studio.name, 'Laurence Berman');
  assert.equal(bySlug.body.studio.slug, 'laurence-berman');
  assert.deepEqual(bySlug.body.studio.services, []);
  assert.equal(bySlug.body.studio.email, undefined, 'never public');
  assert.equal(bySlug.body.studio.password, undefined, 'never public');
  const byId = await request(app).get(`/api/studio-pages/${laurence}`);
  assert.equal(byId.body.studio.slug, 'laurence-berman');
  assert.equal((await request(app).get('/api/studio-pages/Laurence-Berman')).status, 200);
  assert.equal((await request(app).get('/api/studio-pages/nobody-here')).status, 404);
  assert.equal((await request(app).get(`/api/studio-pages/${'x'.repeat(61)}`)).status, 404);
});

test('the studio sets Hebrew text and services; validation rejects bad input', async () => {
  const s = auth(laurence, 'studio');
  const ok = await request(app).patch(`/api/studios/${laurence}`).set(s).send({
    name_he: '  לורנס ברמן ', tagline_he: 'שיאצו בלב ירושלים', location_he: 'אפרים 2, ירושלים',
    services: ['shiatsu', 'massage', 'shiatsu'], city: 'Jerusalem', city_he: 'ירושלים',
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.studio.name_he, 'לורנס ברמן');
  assert.deepEqual(ok.body.studio.services, ['shiatsu', 'massage']);
  assert.equal(ok.body.studio.city, 'Jerusalem');
  assert.equal(ok.body.studio.city_he, 'ירושלים');

  const cleared = await request(app).patch(`/api/studios/${laurence}`).set(s).send({ tagline_he: '' });
  assert.equal(cleared.body.studio.tagline_he, null);
  assert.equal(cleared.body.studio.name_he, 'לורנס ברמן', 'fields not sent are kept');

  for (const bad of [
    { services: ['shiatsu', 'evil'] }, { services: 'shiatsu' }, { name_he: 'x'.repeat(81) },
    { about_he: { a: 1 } }, { slug: '12345' }, { slug: 'Has Spaces' },
  ]) {
    assert.equal((await request(app).patch(`/api/studios/${laurence}`).set(s).send(bad)).status, 400, JSON.stringify(bad));
  }
});

test('only the studio itself can change its page', async () => {
  const other = await request(app).patch(`/api/studios/${laurence}`).set(auth(naomie, 'studio')).send({ name_he: 'x' });
  assert.equal(other.status, 403);
  const user = await request(app).patch(`/api/studios/${laurence}`).set(auth(laurence, 'user')).send({ name_he: 'x' });
  assert.equal(user.status, 403);
  const anon = await request(app).patch(`/api/studios/${laurence}`).send({ name_he: 'x' });
  assert.equal(anon.status, 401);
});

test('changing the page address keeps the old one working; taken addresses are refused', async () => {
  const s = auth(laurence, 'studio');
  const moved = await request(app).patch(`/api/studios/${laurence}`).set(s).send({ slug: 'shiatsu-jerusalem' });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.studio.slug, 'shiatsu-jerusalem');
  const old = await request(app).get('/api/studio-pages/laurence-berman');
  assert.equal(old.status, 200);
  assert.equal(old.body.studio.slug, 'shiatsu-jerusalem', 'old address resolves to the new one');

  // Another studio can't take either the current or the old address.
  const n = auth(naomie, 'studio');
  assert.equal((await request(app).patch(`/api/studios/${naomie}`).set(n).send({ slug: 'shiatsu-jerusalem' })).status, 409);
  assert.equal((await request(app).patch(`/api/studios/${naomie}`).set(n).send({ slug: 'laurence-berman' })).status, 409);

  // Laurence can move back to the old one.
  const back = await request(app).patch(`/api/studios/${laurence}`).set(s).send({ slug: 'laurence-berman' });
  assert.equal(back.status, 200);
  assert.equal((await request(app).get('/api/studio-pages/shiatsu-jerusalem')).body.studio.slug, 'laurence-berman');
  const hist = await pool.query('SELECT slug FROM studio_slug_history WHERE studio_id=$1 ORDER BY slug', [laurence]);
  assert.deepEqual(hist.rows.map(r => r.slug), ['shiatsu-jerusalem']);
});

test('new studios get a slug at signup, and a free one if the name-based one is taken', async () => {
  const r = await request(app).post('/api/signup/studio').send({ name: 'Shiatsu Jerusalem', email: 'sj@test.dev', password: 'long-enough-pass-1' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const row = (await pool.query('SELECT slug FROM studios WHERE id=$1', [r.body.user.id])).rows[0];
  assert.equal(row.slug, 'shiatsu-jerusalem-2', 'shiatsu-jerusalem is Laurence\'s old address');
});

test('the sitemap list and the public studio list include slugs', async () => {
  const pages = await request(app).get('/api/studio-pages');
  assert.equal(pages.status, 200);
  const l = pages.body.studios.find(x => x.slug === 'laurence-berman');
  assert.ok(l.updated_at);
  assert.equal(l.has_he, true);
  const list = await request(app).get('/api/studios');
  assert.ok(list.body.studios.every(x => x.slug));
});

test('cleanPublicFields ignores unrelated keys', () => {
  assert.deepEqual(cleanPublicFields({ about: 'x', name: 'y' }), { fields: {} });
});

test('GET /api/health answers without the database', async () => {
  const r = await request(app).get('/api/health');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true });
  assert.equal(r.headers['cache-control'], 'no-store');
});

test('class list: booked count for everyone, own booking only for that member', async () => {
  const u1 = (await pool.query(`INSERT INTO users (name, email, password, credits) VALUES ('A', 'a-cls@test.dev', 'x', 5) RETURNING id`)).rows[0].id;
  const u2 = (await pool.query(`INSERT INTO users (name, email, password, credits) VALUES ('B', 'b-cls@test.dev', 'x', 5) RETURNING id`)).rows[0].id;
  const cls = (await pool.query(`INSERT INTO classes (studio_id, name, datetime, sport_type, credit_cost, capacity)
                                 VALUES ($1, 'שיאצו', now() + interval '2 days', 'Shiatsu', 0, 1) RETURNING id`, [laurence])).rows[0].id;
  const b = (await pool.query('INSERT INTO bookings (user_id, class_id, payment_status) VALUES ($1,$2,$3) RETURNING id', [u1, cls, 'paid'])).rows[0].id;
  const find = (r) => r.body.classes.find(c => c.id === cls);
  const anon = await request(app).get(`/api/studios/${laurence}/classes`);
  assert.equal(find(anon).booked_count, 1);
  assert.equal(find(anon).my_booking_id, null);
  assert.equal(find(await request(app).get(`/api/studios/${laurence}/classes`).set(auth(u1, 'user'))).my_booking_id, b);
  assert.equal(find(await request(app).get(`/api/studios/${laurence}/classes`).set(auth(u2, 'user'))).my_booking_id, null);
});

test('page theme: a studio picks calm or classic; anything else is refused', async () => {
  const set = (page_theme) => request(app).patch(`/api/studios/${laurence}`).set(auth(laurence, 'studio')).send({ page_theme });
  let r = await set('calm');
  assert.equal(r.status, 200);
  assert.equal(r.body.studio.page_theme, 'calm');
  assert.equal((await request(app).get('/api/studio-pages/laurence-berman')).body.studio.page_theme, 'calm');
  assert.equal((await set('neon')).status, 400);
  assert.equal((await set('<script>')).status, 400);
  r = await set('classic');
  assert.equal(r.status, 200);
  assert.equal(r.body.studio.page_theme, null);
});
