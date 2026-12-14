// Bilingual blog: languages, translations, studio links, sanitising (blog.js).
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
process.env.ADMIN_SECRET = 'test-admin-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const request = require('supertest');
const { cleanBlogHtml, validPostSlug } = require('../blog');

let app, pool, laurence, other;
const ADMIN = { 'x-admin-secret': 'test-admin-secret' };

before(async () => {
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await db.query(fs.readFileSync(path.join(__dirname, '..', 'schema', 'fitflex_schema.sql'), 'utf8'));
  laurence = (await db.query(`INSERT INTO studios (name, email, password) VALUES ('Laurence Berman', 'l@test.dev', 'x') RETURNING id`)).rows[0].id;
  other = (await db.query(`INSERT INTO studios (name, email, password) VALUES ('Other Studio', 'o@test.dev', 'x') RETURNING id`)).rows[0].id;
  // A post from before languages existed: the old table, created the way production has it.
  await db.query(`CREATE TABLE blog_posts (
    id SERIAL PRIMARY KEY, title TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, content TEXT NOT NULL DEFAULT '',
    excerpt TEXT NOT NULL DEFAULT '', cover_image TEXT, tags TEXT[] DEFAULT '{}', author_type TEXT NOT NULL DEFAULT 'admin',
    author_id INTEGER, author_name TEXT NOT NULL DEFAULT 'FitFlex',
    status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('draft','pending','published','rejected')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), published_at TIMESTAMPTZ)`);
  await db.query(`INSERT INTO blog_posts (title, slug, content, published_at) VALUES ('Old post', 'old-post', '<p>Hi</p>', now() - interval '1 year')`);
  await db.end();

  const origErr = console.error;
  console.error = () => {};
  let studioReady, blogReady, schemaReady;
  ({ app, pool, schemaReady, studioReady, blogReady } = require('../server'));
  await schemaReady;
  await studioReady;
  await blogReady;
  await new Promise(r => setTimeout(r, 300));
  console.error = origErr;
});

after(async () => { await pool?.end(); });

const create = (body) => request(app).post('/api/admin/blog').set(ADMIN).send(body);
const patch = (id, body) => request(app).patch(`/api/admin/blog/${id}`).set(ADMIN).send(body);
const reset = async () => {
  await pool.query(`DELETE FROM blog_posts WHERE slug <> 'old-post'`);
};

test('existing posts become English; the new columns are there', async () => {
  const r = await pool.query(`SELECT lang, translation_of, studio_id, updated_at FROM blog_posts WHERE slug='old-post'`);
  assert.equal(r.rows[0].lang, 'en');
  assert.equal(r.rows[0].translation_of, null);
  assert.equal(r.rows[0].studio_id, null);
  assert.ok(r.rows[0].updated_at);
  const old = await request(app).get('/api/blog/old-post');
  assert.equal(old.status, 200);
  assert.equal(old.body.post.lang, 'en');
  assert.equal(old.body.post.translation, null);
  assert.equal(old.body.post.studio, null);
  await assert.rejects(pool.query(`UPDATE blog_posts SET lang='fr' WHERE slug='old-post'`), /blog_posts_lang_check/);
});

test('validPostSlug', () => {
  assert.ok(validPostSlug('what-is-shiatsu-he'));
  assert.ok(!validPostSlug('123'));
  assert.ok(!validPostSlug('ab'));
  assert.ok(!validPostSlug('a--b-c'));
  assert.ok(!validPostSlug('שיאצו'));
});

test('an English post and its Hebrew translation, linked to a studio, both ways', async () => {
  await reset();
  const en = await create({ title: 'What is shiatsu?', slug: 'what-is-shiatsu', content: '<p>Shiatsu…</p>', excerpt: 'A short intro',
    status: 'published', lang: 'en', studio_id: laurence });
  assert.equal(en.status, 201, JSON.stringify(en.body));
  assert.equal(en.body.post.lang, 'en');
  assert.deepEqual(en.body.post.studio, { slug: 'laurence-berman', name: 'Laurence Berman', name_he: null });
  const he = await create({ title: 'מה זה שיאצו?', slug: 'what-is-shiatsu-he', content: '<p>שיאצו…</p>', excerpt: 'מבוא קצר',
    status: 'published', lang: 'he', translation_of: en.body.post.id, studio_id: laurence });
  assert.equal(he.status, 201, JSON.stringify(he.body));
  assert.equal(he.body.post.translation_of, en.body.post.id);

  const gEn = await request(app).get('/api/blog/what-is-shiatsu');
  assert.equal(gEn.status, 200);
  assert.deepEqual(gEn.body.post.translation, { slug: 'what-is-shiatsu-he', lang: 'he', title: 'מה זה שיאצו?' });
  assert.equal(gEn.body.post.studio.slug, 'laurence-berman');
  assert.ok(gEn.body.post.updated_at);
  const gHe = await request(app).get('/api/blog/what-is-shiatsu-he');
  assert.equal(gHe.body.post.lang, 'he');
  assert.deepEqual(gHe.body.post.translation, { slug: 'what-is-shiatsu', lang: 'en', title: 'What is shiatsu?' });
  assert.equal(gHe.body.post.studio.name, 'Laurence Berman');
  // case-insensitive address
  assert.equal((await request(app).get('/api/blog/What-Is-Shiatsu')).status, 200);
});

test('a draft translation is not shown publicly, but the admin sees the pair', async () => {
  await reset();
  const en = (await create({ title: 'EN', slug: 'pair-en', status: 'published' })).body.post;
  await create({ title: 'HE', slug: 'pair-he', lang: 'he', status: 'draft', translation_of: en.id });
  assert.equal((await request(app).get('/api/blog/pair-en')).body.post.translation, null);
  assert.equal((await request(app).get('/api/blog/pair-he')).status, 404);
  const all = (await request(app).get('/api/admin/blog').set(ADMIN)).body.posts;
  assert.equal(all.find(p => p.slug === 'pair-en').translation.slug, 'pair-he');
});

test('list filters by language and studio; bad filters are 400', async () => {
  await reset();
  const a = (await create({ title: 'A', slug: 'a-en', status: 'published', studio_id: laurence })).body.post;
  await create({ title: 'א', slug: 'a-he', lang: 'he', status: 'published', studio_id: laurence, translation_of: a.id });
  await create({ title: 'B', slug: 'b-en', status: 'published', studio_id: other });
  await create({ title: 'Draft', slug: 'c-en', status: 'draft', studio_id: laurence });
  const slugs = async (q) => (await request(app).get(`/api/blog${q}`)).body.posts.map(p => p.slug).sort();
  assert.deepEqual(await slugs('?lang=he'), ['a-he']);
  assert.deepEqual(await slugs('?lang=en'), ['a-en', 'b-en', 'old-post']);
  assert.deepEqual(await slugs('?studio=laurence-berman'), ['a-en', 'a-he']);
  assert.deepEqual(await slugs(`?studio=${laurence}&lang=en`), ['a-en']);
  assert.deepEqual(await slugs('?studio=nobody-here'), []);
  const list = (await request(app).get('/api/blog?lang=en')).body.posts;
  const item = list.find(p => p.slug === 'a-en');
  assert.deepEqual(item.translation, { slug: 'a-he', lang: 'he', title: 'א' });
  assert.equal(item.content, undefined, 'the list does not send whole articles');
  for (const q of ['?lang=fr', '?lang=', '?studio=%3Cx%3E', '?lang=en&lang=he', '?studio=a&studio=b']) {
    assert.equal((await request(app).get(`/api/blog${q}`)).status, 400, q);
  }
});

test('admin validation: bad values 400, unknown ids 404, conflicts 409', async () => {
  await reset();
  const en = (await create({ title: 'EN', slug: 'v-en', status: 'published' })).body.post;
  const he = (await create({ title: 'HE', slug: 'v-he', lang: 'he', translation_of: en.id })).body.post;
  const cases = [
    [{ title: 'x', slug: 'x-1', lang: 'fr' }, 400],
    [{ title: 'x', slug: 'x-2', lang: ['he'] }, 400],
    [{ title: 'x', slug: 'x-3', translation_of: 'abc' }, 400],
    [{ title: 'x', slug: 'x-4', translation_of: 1.5 }, 400],
    [{ title: 'x', slug: 'x-5', studio_id: -1 }, 400],
    [{ title: 'x', slug: 'x-6', studio_id: true }, 400],
    [{ title: 'x', slug: 'x-7', status: 'live' }, 400],
    [{ title: 'x', slug: '123' }, 400],
    [{ title: 'x', slug: 'שלום' }, 400],
    [{ title: '', slug: 'x-8' }, 400],
    [{ slug: 'x-9' }, 400],
    [{ title: 'x', slug: 'x-10', cover_image: 'javascript:alert(1)' }, 400],
    [{ title: 'x', slug: 'x-11', tags: 'a,b' }, 400],
    [{ title: 'x'.repeat(201), slug: 'x-12' }, 400],
    [{ title: 'x', slug: 'x-13', studio_id: 999999 }, 404],
    [{ title: 'x', slug: 'x-14', lang: 'he', translation_of: 999999 }, 404],
    [{ title: 'x', slug: 'x-15', lang: 'en', translation_of: en.id }, 400],   // same language
    [{ title: 'x', slug: 'x-16', lang: 'en', translation_of: he.id }, 400],   // points at a translation
    [{ title: 'x', slug: 'x-17', lang: 'he', translation_of: en.id }, 409],   // already has one
    [{ title: 'x', slug: 'v-en' }, 409],                                      // slug taken
  ];
  for (const [b, status] of cases) {
    const r = await create(b);
    assert.equal(r.status, status, `${JSON.stringify(b).slice(0, 80)} → ${r.status} ${JSON.stringify(r.body)}`);
    assert.ok(r.body.error);
    assert.doesNotMatch(r.body.error, /select|insert|violates|syntax/i);
  }
  for (const raw of ['[1]', '"x"', 'null']) {
    assert.equal((await request(app).post('/api/admin/blog').set(ADMIN).set('Content-Type', 'application/json').send(raw)).status, 400, raw);
  }
  // PATCH: self link, changing the original to the translation's language, linking an original that has a translation
  assert.equal((await patch(he.id, { translation_of: he.id })).status, 400);
  assert.equal((await patch(en.id, { lang: 'he' })).status, 400);
  const other = (await create({ title: 'Other HE', slug: 'v-other', lang: 'he' })).body.post;
  assert.equal((await patch(en.id, { translation_of: other.id })).status, 400, 'en has its own translation');
  assert.equal((await patch(he.id, { studio_id: 999999 })).status, 404);
  assert.equal((await patch('abc', { title: 'x' })).status, 404);
  assert.equal((await patch(999999, { title: 'x' })).status, 404);
  assert.equal((await patch(he.id, { title: '' })).status, 400);
  assert.equal((await request(app).delete('/api/admin/blog/abc').set(ADMIN)).status, 404);
  // allowed: unlink, relink, change studio
  assert.equal((await patch(he.id, { translation_of: null })).body.post.translation_of, null);
  assert.equal((await patch(he.id, { translation_of: en.id, studio_id: laurence })).status, 200);
});

test('admin routes need the admin secret', async () => {
  for (const [m, p] of [['get', '/api/admin/blog'], ['post', '/api/admin/blog'], ['patch', '/api/admin/blog/1'],
    ['delete', '/api/admin/blog/1'], ['patch', '/api/admin/blog/1/approve']]) {
    assert.equal((await request(app)[m](p).send({ title: 'x', slug: 'xyz' })).status, 403, `${m} ${p}`);
    assert.equal((await request(app)[m](p).set('x-admin-secret', 'wrong').send({})).status, 403, `${m} ${p}`);
  }
});

test('updated_at moves on edit; deleting an original unlinks its translation; deleting a studio unlinks posts', async () => {
  await reset();
  const en = (await create({ title: 'EN', slug: 'd-en', status: 'published', studio_id: other })).body.post;
  const he = (await create({ title: 'HE', slug: 'd-he', lang: 'he', status: 'published', translation_of: en.id })).body.post;
  await new Promise(r => setTimeout(r, 20));
  const edited = (await patch(he.id, { excerpt: 'new' })).body.post;
  assert.ok(new Date(edited.updated_at) > new Date(he.updated_at));
  assert.equal(edited.published_at, he.published_at, 'editing keeps the publish date');
  assert.equal((await request(app).delete(`/api/admin/blog/${en.id}`).set(ADMIN)).status, 200);
  const g = await request(app).get('/api/blog/d-he');
  assert.equal(g.body.post.translation, null);
  assert.equal(g.body.post.translation_of, null);
  const p = (await create({ title: 'S', slug: 'd-studio', status: 'published', studio_id: other })).body.post;
  await pool.query('DELETE FROM studios WHERE id=$1', [other]);
  const after = (await request(app).get('/api/blog/d-studio')).body.post;
  assert.equal(after.studio, null);
  assert.equal(after.studio_id, null);
  assert.ok(p.id);
});

test('content is sanitised on write: hostile HTML is stripped, the article survives', async () => {
  await reset();
  const hostile = [
    '<h2>Title</h2><p>Good <strong>bold</strong> <em>em</em> <a href="https://ok.example/x">link</a></p>',
    '<script>alert(1)</script><style>body{display:none}</style><iframe src="https://evil.example"></iframe>',
    '<p onclick="alert(2)" style="color:red">clicky</p>',
    '<a href="javascript:alert(3)">js</a><a href="JaVaScRiPt:alert(4)">js2</a><a href="//evil.example">pr</a>',
    '<a href="data:text/html,<script>alert(5)</script>">data</a>',
    '<img src="http://insecure.example/a.png" onerror="alert(6)"><img src="https://cdn.example/b.png" alt="b">',
    '<img src="javascript:alert(7)"><svg onload="alert(8)"><circle/></svg><object data="x"></object>',
    '<form action="https://evil.example"><input name="p"></form><math><mi xlink:href="javascript:alert(9)">m</mi></math>',
    '<blockquote>quote</blockquote><figure><img src="https://cdn.example/c.png"><figcaption>cap</figcaption></figure>',
    '<a href="mailto:a@b.example">mail</a><ul><li>one</li></ul><ol><li>two</li></ol>',
    '<p>&lt;script&gt; stays text</p><noscript><p>x</p></noscript>',
  ].join('');
  const r = await create({ title: 'Hostile', slug: 'hostile', status: 'published', content: hostile });
  assert.equal(r.status, 201);
  const c = (await request(app).get('/api/blog/hostile')).body.post.content;
  for (const bad of [/<script/i, /<style/i, /<iframe/i, /<svg/i, /<object/i, /<form/i, /<input/i, /<math/i, /<noscript/i,
    /\son[a-z]+=/i, /style=/i, /javascript:/i, /data:text/i, /href="\/\//, /http:\/\/insecure/]) {
    assert.doesNotMatch(c, bad, String(bad));
  }
  for (const good of ['<h2>Title</h2>', '<strong>bold</strong>', '<em>em</em>', 'href="https://ok.example/x"',
    'rel="noopener noreferrer"', '<img src="https://cdn.example/b.png" alt="b" />', '<blockquote>quote</blockquote>',
    '<figcaption>cap</figcaption>', 'href="mailto:a@b.example"', '<li>one</li>', '&lt;script&gt; stays text']) {
    assert.ok(c.includes(good), `kept: ${good}\n${c}`);
  }
  // PATCH sanitises too
  const p = await patch(r.body.post.id, { content: '<p>ok</p><script>alert(1)</script>' });
  assert.equal(p.body.post.content, '<p>ok</p>');
  assert.equal(cleanBlogHtml('<a href="https://x.example" target="_self" rel="opener">x</a>'),
    '<a href="https://x.example" target="_blank" rel="noopener noreferrer">x</a>');
});

test('approve publishes and stamps updated_at', async () => {
  await reset();
  const p = (await create({ title: 'Pending', slug: 'pending-one', status: 'pending' })).body.post;
  assert.equal((await request(app).get('/api/blog/pending-one')).status, 404);
  const a = await request(app).patch(`/api/admin/blog/${p.id}/approve`).set(ADMIN);
  assert.equal(a.status, 200);
  assert.equal(a.body.post.status, 'published');
  assert.equal((await request(app).get('/api/blog/pending-one')).status, 200);
});

test('a post address that is not a valid slug is a plain 404 (no DB error)', async () => {
  for (const s of ['%3Cscript%3E', 'a'.repeat(101), 'שיאצו', 'x%27%20OR%201%3D1']) {
    assert.equal((await request(app).get(`/api/blog/${s}`)).status, 404, s);
  }
});

// ---------- studios write their own posts ----------
const jwt = require('jsonwebtoken');
const tokenFor = (id, role = 'studio') => `Bearer ${jwt.sign({ id, role, email: 'x@test.dev' }, 'test-jwt-secret')}`;
const asStudio = (id) => ({
  list: () => request(app).get('/api/studio/blog').set('Authorization', tokenFor(id)),
  create: (b) => request(app).post('/api/studio/blog').set('Authorization', tokenFor(id)).send(b),
  patch: (pid, b) => request(app).patch(`/api/studio/blog/${pid}`).set('Authorization', tokenFor(id)).send(b),
  del: (pid) => request(app).delete(`/api/studio/blog/${pid}`).set('Authorization', tokenFor(id)),
});
const setVerified = (id, v) => pool.query('UPDATE studios SET verified=$1 WHERE id=$2', [v, id]);
// An earlier test deletes 'other'; the studio tests use their own second studio.
let yogi;
const yogiId = async () => yogi ?? (yogi = (await pool.query(
  `INSERT INTO studios (name, email, password) VALUES ('Yogi Studio', 'y@test.dev', 'x') RETURNING id`)).rows[0].id);

test('a verified studio publishes straight away, as itself and about itself', async () => {
  await reset();
  await setVerified(laurence, true);
  const r = await asStudio(laurence).create({
    title: 'What is shiatsu?', slug: 'studio-shiatsu', content: '<p>Hi</p><script>x</script>', publish: true,
    // ignored: a studio can't pick another studio, author, status or type
    studio_id: await yogiId(), author_name: 'Someone else', status: 'draft', author_type: 'admin',
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const p = r.body.post;
  assert.equal(p.status, 'published');
  assert.equal(p.studio_id, laurence);
  assert.equal(p.author_name, 'Laurence Berman');
  assert.equal(p.author_type, 'studio');
  assert.equal(p.content, '<p>Hi</p>');
  assert.ok(p.published_at);
  const pub = await request(app).get('/api/blog/studio-shiatsu');
  assert.equal(pub.status, 200);
  assert.equal(pub.body.post.studio.slug, 'laurence-berman');
  // A draft stays private
  const d = await asStudio(laurence).create({ title: 'Draft', slug: 'studio-draft', publish: false });
  assert.equal(d.body.post.status, 'draft');
  assert.equal((await request(app).get('/api/blog/studio-draft')).status, 404);
});

test('an unverified studio\'s post waits for the admin; verifying later lets edits go live', async () => {
  await reset();
  await setVerified(await yogiId(), false);
  const r = await asStudio(await yogiId()).create({ title: 'Yoga basics', slug: 'yoga-basics', publish: true });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.post.status, 'pending');
  assert.equal((await request(app).get('/api/blog/yoga-basics')).status, 404);
  // Editing keeps it waiting
  assert.equal((await asStudio(await yogiId()).patch(r.body.post.id, { title: 'Yoga basics 2' })).body.post.status, 'pending');
  // The admin approves it
  await request(app).patch(`/api/admin/blog/${r.body.post.id}/approve`).set(ADMIN);
  assert.equal((await request(app).get('/api/blog/yoga-basics')).status, 200);
  // An unverified studio editing a live post sends it back for approval
  assert.equal((await asStudio(await yogiId()).patch(r.body.post.id, { content: '<p>new</p>' })).body.post.status, 'pending');
  // Once verified, publishing goes live
  await setVerified(await yogiId(), true);
  assert.equal((await asStudio(await yogiId()).patch(r.body.post.id, { publish: true })).body.post.status, 'published');
  // Unpublish → draft
  assert.equal((await asStudio(await yogiId()).patch(r.body.post.id, { publish: false })).body.post.status, 'draft');
  await setVerified(await yogiId(), false);
});

test('a studio only sees, edits and deletes its own posts', async () => {
  await reset();
  await setVerified(laurence, true);
  const mine = (await asStudio(laurence).create({ title: 'Mine', slug: 'laurence-own', publish: true })).body.post;
  const theirs = (await asStudio(await yogiId()).create({ title: 'Theirs', slug: 'other-own', publish: false })).body.post;
  const byAdmin = (await create({ title: 'By admin about Laurence', slug: 'admin-about-laurence', studio_id: laurence, status: 'published' })).body.post;
  // Laurence sees her own post and the admin's post about her (read-only), not the other studio's
  const l = await asStudio(laurence).list();
  assert.equal(l.status, 200);
  assert.equal(l.body.verified, true);
  assert.deepEqual(l.body.posts.map(p => [p.slug, p.mine]).sort(), [['admin-about-laurence', false], ['laurence-own', true]]);
  // Another studio's post, or the admin's: 404 for edit and delete; nothing changes
  for (const id of [theirs.id, byAdmin.id]) {
    assert.equal((await asStudio(laurence).patch(id, { title: 'hacked' })).status, 404);
    assert.equal((await asStudio(laurence).del(id)).status, 404);
  }
  assert.equal((await pool.query('SELECT title FROM blog_posts WHERE id=$1', [theirs.id])).rows[0].title, 'Theirs');
  assert.equal((await pool.query('SELECT count(*)::int n FROM blog_posts WHERE id=$1', [byAdmin.id])).rows[0].n, 1);
  // Her own: delete works
  assert.equal((await asStudio(laurence).del(mine.id)).status, 200);
  assert.equal((await asStudio(laurence).del(mine.id)).status, 404);
  // Members, logged-out visitors and bad ids
  assert.equal((await request(app).get('/api/studio/blog').set('Authorization', tokenFor(laurence, 'user'))).status, 403);
  assert.equal((await request(app).post('/api/studio/blog').send({ title: 'x', slug: 'xyz' })).status, 401);
  assert.equal((await asStudio(laurence).patch('abc', { title: 'x' })).status, 404);
  assert.equal((await asStudio(laurence).create({ title: 'x', slug: 'xyz', publish: 'yes' })).status, 400);
  assert.equal((await asStudio(laurence).create({ title: '', slug: 'xyz' })).status, 400);
  assert.equal((await asStudio(laurence).create({ title: 'Dup', slug: 'other-own' })).status, 409);
});

test('a studio translates its own posts, or the admin\'s posts about it, never another studio\'s', async () => {
  await reset();
  await setVerified(laurence, true);
  const en = (await asStudio(laurence).create({ title: 'Shiatsu', slug: 'l-shiatsu', lang: 'en', publish: true })).body.post;
  const he = await asStudio(laurence).create({ title: 'שיאצו', slug: 'l-shiatsu-he', lang: 'he', translation_of: en.id, publish: true });
  assert.equal(he.status, 201, JSON.stringify(he.body));
  assert.equal((await request(app).get('/api/blog/l-shiatsu')).body.post.translation.slug, 'l-shiatsu-he');
  // The admin's post about her
  const adminEn = (await create({ title: 'Admin EN', slug: 'admin-en', studio_id: laurence, status: 'published' })).body.post;
  assert.equal((await asStudio(laurence).create({ title: 'תרגום', slug: 'admin-en-he', lang: 'he', translation_of: adminEn.id })).status, 201);
  // Another studio's post, or a post about no studio: looks like it doesn't exist
  const otherEn = (await asStudio(await yogiId()).create({ title: 'Other EN', slug: 'other-en' })).body.post;
  const noStudio = (await create({ title: 'General', slug: 'general-en', status: 'published' })).body.post;
  for (const id of [otherEn.id, noStudio.id, 999999]) {
    const r = await asStudio(laurence).create({ title: 'x', slug: `tr-${id}`, lang: 'he', translation_of: id });
    assert.equal(r.status, 404, String(id));
  }
  // The usual rules still apply
  assert.equal((await asStudio(laurence).create({ title: 'x', slug: 'second-he', lang: 'he', translation_of: en.id })).status, 409);
  assert.equal((await asStudio(laurence).create({ title: 'x', slug: 'same-lang', lang: 'en', translation_of: en.id })).status, 400);
});

test('studio gender_he: saved by the studio, validated, and public', async () => {
  const tok = tokenFor(laurence);
  const ok = await request(app).patch(`/api/studios/${laurence}`).set('Authorization', tok).send({ gender_he: 'f' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.studio.gender_he, 'f');
  assert.equal((await request(app).get('/api/studio-pages/laurence-berman')).body.studio.gender_he, 'f');
  assert.equal((await request(app).get('/api/studios')).body.studios.find(s => s.id === laurence).gender_he, 'f');
  for (const bad of ['female', 'x', 1, true]) {
    assert.equal((await request(app).patch(`/api/studios/${laurence}`).set('Authorization', tok).send({ gender_he: bad })).status, 400, String(bad));
  }
  assert.equal((await request(app).patch(`/api/studios/${laurence}`).set('Authorization', tok).send({ gender_he: '' })).body.studio.gender_he, null);
  await request(app).patch(`/api/studios/${laurence}`).set('Authorization', tok).send({ gender_he: 'f' });
});

test('a post written straight into the database is still cleaned when read', async () => {
  await pool.query(`INSERT INTO blog_posts (title, slug, content, status, published_at, lang)
                    VALUES ('Raw', 'raw-db-post', '<p>ok</p><script>alert(1)</script><img src=x onerror=alert(1)>', 'published', now(), 'en')`);
  const r = await request(app).get('/api/blog/raw-db-post');
  assert.equal(r.status, 200);
  assert.match(r.body.post.content, /<p>ok<\/p>/);
  assert.doesNotMatch(r.body.post.content, /script|onerror/);
});
