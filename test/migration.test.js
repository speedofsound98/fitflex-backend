// Migration safety for the running/Garmin launch, against a production-like database.
//
// 1. Build the DB the way production looks *today*: schema/fitflex_schema.sql, one boot of the server
//    (creates everything main already has: nutrition, blog, credits_paid columns, …), then remove exactly
//    the objects this launch adds (run_routes, run_activities, garmin_*, users.running_prefs) and the
//    studio-page objects (studios.slug and the Hebrew/services columns, studio_slug_history) and the
//    studio-profile columns (studios.opening_hours … contact, slot_bookings.lang/reminder_sent_at) and the
//    bilingual-blog objects (blog_posts.lang/translation_of/studio_id/updated_at and their indexes).
// 2. Fill it with realistic existing data.
// 3. Start `node server.js` twice in a row with NODE_ENV=production and Render's env vars (dummy values,
//    from DEPLOY_WORKFLOW.md "Part 4"). Check: no startup errors, the new tables exist, existing rows and
//    counts are unchanged, and the second start changes nothing (data or schema).
//
// Uses its own database (fitflex_migration_test) so it never collides with the other test files.

const ADMIN_URL = process.env.TEST_PG_ADMIN_URL || 'postgresql://localhost:5432/postgres';
const DB_NAME = 'fitflex_migration_test';
const DB_URL = (() => { const u = new URL(ADMIN_URL); u.pathname = `/${DB_NAME}`; return u.toString(); })();

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const { validSlug } = require('../studio-public');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');

const ROOT = path.join(__dirname, '..');
const JWT_SECRET = 'test-jwt-secret-migration';

// What Render has (DEPLOY_WORKFLOW.md Part 4), with dummy values. Twilio is optional and unset there.
// The child gets ONLY these (plus PATH/HOME), so nothing from the developer's shell or .env leaks in.
function renderEnv(port) {
  return {
    PATH: process.env.PATH, HOME: process.env.HOME,
    // libpq falls back to the OS user when the URL has no user name (local dev; CI's URL has one)
    ...Object.fromEntries(['USER', 'PGUSER', 'PGPASSWORD'].filter(k => process.env[k]).map(k => [k, process.env[k]])),
    NODE_ENV: 'production',
    PORT: String(port),
    DATABASE_URL: DB_URL,
    FRONTEND_URL: 'https://your-portfolio-g56q.vercel.app',
    JWT_SECRET,
    ADMIN_SECRET: 'dummy-admin-secret',
    RESEND_API_KEY: 're_dummy_not_a_real_key',
    RESEND_FROM_EMAIL: 'FitFlex <noreply@example.com>',
    STRIPE_SECRET_KEY: 'sk_test_dummy_not_used_for_network',
    STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
  };
}

// Objects this launch adds; everything else already exists in production.
const NEW_TABLES = ['run_routes', 'run_activities', 'garmin_connections', 'garmin_daily', 'garmin_oauth_states'];
const NEW_INDEXES = ['idx_run_routes_user', 'idx_run_activities_user', 'uq_run_activities_external',
  'idx_garmin_conn_guid', 'idx_garmin_oauth_user'];

let db;

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try { if (await fn()) return; } catch (e) { last = e; }
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${last.message}` : ''}`);
}

const newObjectsPresent = async () => {
  const t = await db.query(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tablename = ANY($1)`, [NEW_TABLES]);
  const i = await db.query(`SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname='public' AND indexname = ANY($1)`, [NEW_INDEXES]);
  const c = await db.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='users' AND column_name='running_prefs'`);
  const k = await db.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname='run_activities_source_check'
                              AND pg_get_constraintdef(oid) LIKE '%garmin%'`);
  if (!(t.rows[0].n === NEW_TABLES.length && i.rows[0].n === NEW_INDEXES.length && c.rows[0].n === 1 && k.rows[0].n === 1)) return false;
  // Studio pages: the columns exist and every studio has been given a slug.
  const sc = await db.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='studios' AND column_name = ANY($1)`, [[...STUDIO_COLS, ...PROFILE_COLS]]);
  if (sc.rows[0].n !== STUDIO_COLS.length + PROFILE_COLS.length) return false;
  const bc = await db.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='slot_bookings' AND column_name = ANY($1)`, [SLOT_BOOKING_COLS]);
  if (bc.rows[0].n !== SLOT_BOOKING_COLS.length) return false;
  // Reminders sent once (server.js)
  const rc = await db.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='bookings' AND column_name='reminder_sent_at'`);
  if (rc.rows[0].n !== 1 || !(await db.query(`SELECT to_regclass('public.event_reminders_sent') AS t`)).rows[0].t) return false;
  const pc = await db.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='blog_posts' AND column_name = ANY($1)`, [BLOG_COLS]);
  const pi = await db.query(`SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname='public' AND indexname = ANY($1)`, [BLOG_INDEXES]);
  if (pc.rows[0].n !== BLOG_COLS.length || pi.rows[0].n !== BLOG_INDEXES.length) return false;
  return (await db.query('SELECT count(*)::int AS n FROM studios WHERE slug IS NULL')).rows[0].n === 0;
};
const STUDIO_COLS = ['slug', 'name_he', 'tagline_he', 'about_he', 'location_he', 'city_he', 'gender_he', 'page_theme', 'services', 'updated_at'];
// Studio profile 2.0 (studio-profile.js)
const PROFILE_COLS = ['opening_hours', 'session_minutes', 'service_details', 'languages', 'bring', 'bring_he', 'step_free',
  'floor', 'floor_he', 'parking', 'parking_he', 'access_notes', 'access_notes_he', 'neighbourhood_he', 'contact', 'programs', 'programs_he', 'geo_lat', 'geo_lng'];
const SLOT_BOOKING_COLS = ['lang', 'reminder_sent_at'];
// Bilingual blog (blog.js): new columns on blog_posts (dropping them also drops their indexes,
// the lang CHECK and the two foreign keys).
const BLOG_COLS = ['lang', 'translation_of', 'studio_id', 'updated_at'];
const BLOG_INDEXES = ['uq_blog_posts_translation_of', 'idx_blog_posts_studio'];

// Starts `node server.js` as Render would, waits until it serves and its migrations have settled, then stops it.
async function boot(label, { expectNew = true } = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: renderEnv(port), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
  try {
    const base = `http://127.0.0.1:${port}`;
    await waitFor(async () => (await fetch(`${base}/api/ping`)).ok, `${label}: /api/ping`);
    if (expectNew) await waitFor(newObjectsPresent, `${label}: new tables`);
    // A member's token works against the new tables in production mode
    const user = (await db.query('SELECT id FROM users ORDER BY id LIMIT 1')).rows[0]?.id || 1;
    const token = jwt.sign({ id: user, role: 'user', email: 'u@example.com' }, JWT_SECRET, { expiresIn: '1h' });
    await waitFor(async () => (await fetch(`${base}/api/running/stats`, { headers: { Authorization: `Bearer ${token}` } })).status === 200,
      `${label}: /api/running/stats`);
    const anon = await fetch(`${base}/api/running/stats`);
    const garmin = await fetch(`${base}/api/garmin/status`, { headers: { Authorization: `Bearer ${token}` } });
    // Let any trailing startup statements (un-awaited .then chains) finish.
    await waitFor(async () => (await db.query(`SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname=$1 AND state='active' AND pid <> pg_backend_pid()`, [DB_NAME])).rows[0].n === 0, `${label}: idle DB`);
    await sleep(500);
    return { out, anonStatus: anon.status, garminStatus: garmin.status, garminBody: await garmin.json() };
  } finally {
    child.kill('SIGTERM');
    const r = await Promise.race([exited, sleep(5000).then(() => null)]);
    if (!r) child.kill('SIGKILL');
  }
}

// Log lines that indicate a problem. The server's normal startup lines are informational.
const problems = (out) => out.split('\n').filter((l) => /error|unhandled|exception|deprecat|warn|ECONN|FATAL/i.test(l));

// Row-level fingerprint of a table over the given columns (order-independent).
async function tableHash(table, cols) {
  const list = cols.map((c) => `"${c}"`).join(', ');
  const r = await db.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(t, E'\\n' ORDER BY t), '')) AS h
                              FROM (SELECT ROW(${list})::text AS t FROM "${table}") s`);
  return r.rows[0];
}
async function columnsOf() {
  const r = await db.query(`SELECT table_name, array_agg(column_name::text ORDER BY ordinal_position) AS cols
                              FROM information_schema.columns WHERE table_schema='public' GROUP BY table_name`);
  return Object.fromEntries(r.rows.map((x) => [x.table_name, x.cols]));
}
async function dataSnapshot(cols) {
  const out = {};
  for (const [t, c] of Object.entries(cols)) out[t] = await tableHash(t, c);
  return out;
}
async function schemaFingerprint() {
  const r = await db.query(`
    SELECT 'col '||table_name||'.'||column_name||' '||data_type||' '||is_nullable||' '||coalesce(column_default,'') AS x
      FROM information_schema.columns WHERE table_schema='public'
    UNION ALL SELECT 'idx '||indexname||' '||indexdef FROM pg_indexes WHERE schemaname='public'
    UNION ALL SELECT 'con '||c.conrelid::regclass::text||' '||c.conname||' '||pg_get_constraintdef(c.oid)
      FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname='public'
    UNION ALL SELECT 'seq '||sequencename||' '||coalesce(last_value::text,'-') FROM pg_sequences WHERE schemaname='public'
    ORDER BY 1`);
  return r.rows.map((x) => x.x);
}

async function seed() {
  // ~realistic volumes; generate_series keeps it fast. Some legacy rows have NULL credits_paid.
  const q = (sql) => db.query(sql);
  await q(`INSERT INTO users (name, email, password, credits)
           SELECT 'User '||g, 'user'||g||'@example.com', '$2b$10$abcdefghijklmnopqrstuv', g % 37 FROM generate_series(1,300) g`);
  await q(`UPDATE users SET nutrition_goal = '{"calories":2200}'::jsonb WHERE id % 10 = 0`);
  await q(`INSERT INTO studios (name, email, password, city, about)
           SELECT 'Studio '||g, 'studio'||g||'@example.com', 'x', 'Tel Aviv', 'About studio '||g FROM generate_series(1,25) g`);
  await q(`INSERT INTO classes (studio_id, name, datetime, credit_cost, capacity)
           SELECT 1 + g % 25, 'Class '||g, now() - interval '30 days' + g * interval '7 hours', 1 + g % 3, 10 + g % 10
             FROM generate_series(1,200) g`);
  await q(`INSERT INTO bookings (user_id, class_id, credits_paid)
           SELECT 1 + g % 300, 1 + g % 200, CASE WHEN g % 4 = 0 THEN NULL ELSE 1 + g % 3 END FROM generate_series(1,800) g`);
  await q(`INSERT INTO appointment_slots (studio_id, datetime)
           SELECT 1 + g % 25, now() + g * interval '1 hour' FROM generate_series(1,100) g`);
  await q(`INSERT INTO slot_bookings (slot_id, user_id) SELECT g, 1 + g % 300 FROM generate_series(1,60) g`);
  await q(`INSERT INTO credit_purchases (user_id, credits, amount_cents, expires_at, stripe_session_id)
           SELECT 1 + g % 300, 10, 1000, now() + interval '1 year', 'cs_test_'||g FROM generate_series(1,150) g`);
  await q(`INSERT INTO notifications (recipient_type, recipient_id, type, title, body)
           SELECT CASE WHEN g % 5 = 0 THEN 'studio' ELSE 'user' END, 1 + g % 25, 'booking', 'Booked', 'Body '||g FROM generate_series(1,500) g`);
  await q(`INSERT INTO groups (name, creator_id) SELECT 'Group '||g, g FROM generate_series(1,15) g`);
  await q(`INSERT INTO group_members (group_id, user_id) SELECT 1 + g % 15, g FROM generate_series(1,200) g`);
  await q(`INSERT INTO group_posts (group_id, user_id, content) SELECT 1 + g % 15, g, 'Post '||g FROM generate_series(1,120) g`);
  await q(`INSERT INTO post_comments (post_id, user_id, content) SELECT 1 + g % 120, 1 + g % 300, 'Comment '||g FROM generate_series(1,300) g`);
  await q(`INSERT INTO user_follows (follower_id, following_id) SELECT g, 1 + (g * 7) % 300 FROM generate_series(1,250) g WHERE g <> 1 + (g * 7) % 300`);
  await q(`INSERT INTO direct_messages (sender_type, sender_id, recipient_type, recipient_id, content)
           SELECT 'user', 1 + g % 300, 'studio', 1 + g % 25, 'Hello '||g FROM generate_series(1,400) g`);
  await q(`INSERT INTO nutrition_entries (user_id, entry_date, name, protein, carbs, fat, calories)
           SELECT 1 + g % 300, current_date - (g % 60), 'Meal '||g, 20.5, 50, 10, 450 FROM generate_series(1,1500) g`);
  await q(`INSERT INTO blog_posts (title, slug, content, excerpt, status, published_at)
           SELECT 'Post '||g, 'post-'||g, '<p>Body '||g||'</p>', 'Excerpt '||g,
                  CASE WHEN g % 5 = 0 THEN 'draft' ELSE 'published' END,
                  CASE WHEN g % 5 = 0 THEN NULL ELSE now() - g * interval '1 day' END FROM generate_series(1,40) g`);
  await q(`INSERT INTO nutrition_water (user_id, entry_date, ml)
           SELECT 1 + g % 300, current_date - (g / 300), 250 * (1 + g % 8) FROM generate_series(1,600) g`);
}

before(async () => {
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await admin.end();
  db = new Client({ connectionString: DB_URL });
  await db.connect();
  await db.query(fs.readFileSync(path.join(ROOT, 'schema', 'fitflex_schema.sql'), 'utf8'));
});

after(async () => {
  await db?.end();
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  await admin.end();
});

let preCols, preData, preSchema, boot1, boot2;

test('setup: a production-like DB (today\'s schema, none of the launch objects, realistic data)', async () => {
  // Boot once to create what production already has, then remove exactly what this launch adds.
  await boot('boot 0');
  await db.query(`DROP TABLE ${NEW_TABLES.join(', ')} CASCADE`);
  await db.query('ALTER TABLE users DROP COLUMN running_prefs');
  await db.query('DROP TABLE studio_slug_history');
  await db.query(`ALTER TABLE studios ${[...STUDIO_COLS, ...PROFILE_COLS].map(c => `DROP COLUMN ${c}`).join(', ')}`);
  await db.query(`ALTER TABLE slot_bookings ${SLOT_BOOKING_COLS.map(c => `DROP COLUMN ${c}`).join(', ')}`);
  await db.query('ALTER TABLE bookings DROP COLUMN reminder_sent_at');
  await db.query('DROP TABLE event_reminders_sent');
  await db.query(`ALTER TABLE blog_posts ${BLOG_COLS.map(c => `DROP COLUMN ${c}`).join(', ')}`);
  assert.equal(await newObjectsPresent(), false);
  await seed();
  preCols = await columnsOf();
  preData = await dataSnapshot(preCols);
  preSchema = await schemaFingerprint();
  assert.equal(preData.users.n, 300);
  assert.equal(preData.nutrition_entries.n, 1500);
  assert.equal(preData.bookings.n, 800);
});

test('first production start: no startup errors, the new tables exist, existing data unchanged', async () => {
  boot1 = await boot('boot 1');
  assert.deepEqual(problems(boot1.out), [], `startup log:\n${boot1.out}`);
  // The log really was captured (so "no problems" above isn't vacuous), and the Render env was used
  assert.match(boot1.out, /FitFlex backend running/);
  assert.match(boot1.out, /\[email\] Resend active/);
  assert.doesNotMatch(boot1.out, /development mode/);
  assert.equal(boot1.anonStatus, 401, 'running API needs a token in production');
  assert.equal(boot1.garminStatus, 200);
  assert.deepEqual(boot1.garminBody, { providers: [] }, 'Garmin providers are off without GARMIN_* env');

  assert.equal(await newObjectsPresent(), true);
  for (const t of NEW_TABLES) {
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n, 0, `${t} starts empty`);
  }
  // Every pre-existing table: same row count and same contents in the pre-existing columns
  const after = await dataSnapshot(preCols);
  assert.deepEqual(after, preData);
  // The only schema additions are the launch objects; nothing pre-existing was altered or dropped
  const now = await schemaFingerprint();
  const removed = preSchema.filter((x) => !now.includes(x));
  assert.deepEqual(removed, [], 'pre-existing schema objects changed');
  const added = now.filter((x) => !preSchema.includes(x));
  for (const x of added) {
    assert.match(x, /run_routes|run_activities|garmin_|users\.running_prefs|studio_slug_history|uq_studios_slug|studios\.(slug|name_he|tagline_he|about_he|location_he|city_he|gender_he|page_theme|services|updated_at|opening_hours|session_minutes|service_details|languages|bring|bring_he|step_free|floor|floor_he|parking|parking_he|access_notes|access_notes_he|neighbourhood_he|contact|programs|programs_he|geo_lat|geo_lng) |studios studios_gender_he_check |slot_bookings\.(lang|reminder_sent_at) |bookings\.reminder_sent_at |event_reminders_sent|blog_posts\.(lang|translation_of|studio_id|updated_at) |uq_blog_posts_translation_of|idx_blog_posts_studio|blog_posts blog_posts_(lang_check|translation_of_fkey|studio_id_fkey) /, `unexpected schema change: ${x}`);
  }
  // Every existing studio got a unique, name-based page address
  const slugs = (await db.query('SELECT slug FROM studios')).rows.map(r => r.slug);
  assert.equal(new Set(slugs).size, slugs.length);
  for (const sl of slugs) assert.ok(validSlug(sl), sl);
  // Existing blog posts all became English, unlinked
  const bp = await db.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE lang='en' AND translation_of IS NULL AND studio_id IS NULL)::int AS en
                               FROM blog_posts`);
  assert.deepEqual(bp.rows[0], { n: 40, en: 40 });
  // users got running_prefs = NULL, nothing else
  assert.equal((await db.query('SELECT count(*)::int AS n FROM users WHERE running_prefs IS NOT NULL')).rows[0].n, 0);
});

test('second production start is a no-op: identical data and schema, no errors', async () => {
  const cols = await columnsOf();
  const data = await dataSnapshot(cols);
  const schema = await schemaFingerprint();
  boot2 = await boot('boot 2');
  assert.deepEqual(problems(boot2.out), [], `startup log:\n${boot2.out}`);
  assert.deepEqual(await dataSnapshot(cols), data);
  assert.deepEqual(await schemaFingerprint(), schema);
});

test('the new run_activities source check accepts every source the code writes', async () => {
  const uid = (await db.query('SELECT id FROM users ORDER BY id LIMIT 1')).rows[0].id;
  for (const source of ['manual', 'route', 'gpx', 'garmin']) {
    await db.query(`INSERT INTO run_activities (user_id, title, started_at, distance_m, duration_s, source)
                    VALUES ($1, 't', now(), 1000, 300, $2)`, [uid, source]);
  }
  await assert.rejects(db.query(`INSERT INTO run_activities (user_id, title, started_at, distance_m, duration_s, source)
                                 VALUES ($1, 't', now(), 1000, 300, 'strava')`, [uid]));
  await db.query('DELETE FROM run_activities');
});
