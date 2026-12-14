// Emails end to end: who gets what when a class or an appointment is booked, cancelled and
// reminded, with the calendar file (.ics) and Google Calendar link for both the member and the
// studio. Needs a local Postgres; uses its own throwaway `fitflex_email_test` DB.
const ADMIN_URL = process.env.TEST_PG_ADMIN_URL || 'postgresql://localhost:5432/postgres';
const TEST_DB = 'fitflex_email_test';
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
const { outbox, buildICS, googleCalendarUrl, icsText } = require('../email-kit');

let app, pool, server, studio, member, memberHe, quiet, group;

const auth = (id, role) => ({
  Authorization: `Bearer ${jwt.sign({ id, role, email: `${role}${id}@test.dev` }, process.env.JWT_SECRET)}`,
});
const to = (addr) => outbox.filter(m => m.to === addr);
const hoursFromNow = (h) => new Date(Date.now() + h * 3600e3);
const credits = async (id) => (await pool.query('SELECT credits FROM users WHERE id=$1', [id])).rows[0].credits;

// A calendar file that calendars will accept: CRLF lines of at most 75 octets, one event,
// times in UTC. Returns its properties, with folded lines joined back.
function parseICS(ics) {
  assert.ok(ics.endsWith('\r\n'), 'ends with CRLF');
  for (const l of ics.split('\r\n')) assert.ok(Buffer.byteLength(l) <= 75, `line over 75 octets: ${l}`);
  assert.doesNotMatch(ics.replace(/\r\n/g, ''), /[\r\n]/, 'no bare line breaks');
  const lines = ics.replace(/\r\n /g, '').split('\r\n').filter(Boolean);
  assert.equal(lines[0], 'BEGIN:VCALENDAR');
  assert.equal(lines.at(-1), 'END:VCALENDAR');
  assert.equal(lines.filter(l => l === 'BEGIN:VEVENT').length, 1);
  const props = {};
  for (const l of lines) { const i = l.indexOf(':'); props[l.slice(0, i)] = l.slice(i + 1); }
  assert.equal(props.METHOD, 'PUBLISH');
  assert.match(props.DTSTART, /^\d{8}T\d{6}Z$/);
  assert.match(props.DTEND, /^\d{8}T\d{6}Z$/);
  return props;
}
const icsTime = (d) => new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

before(async () => {
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await db.query(fs.readFileSync(path.join(__dirname, '..', 'schema', 'fitflex_schema.sql'), 'utf8'));
  studio = (await db.query(`INSERT INTO studios (name, email, password, location, city) VALUES ('Laurence Berman', 'laurence@test.dev', 'x', 'Efraim 2', 'Jerusalem') RETURNING id`)).rows[0].id;
  member = (await db.query(`INSERT INTO users (name, email, password, credits) VALUES ('Dana', 'dana@test.dev', 'x', 20) RETURNING id`)).rows[0].id;
  memberHe = (await db.query(`INSERT INTO users (name, email, password, credits) VALUES ('נועה', 'noa@test.dev', 'x', 20) RETURNING id`)).rows[0].id;
  quiet = (await db.query(`INSERT INTO users (name, email, password, credits) VALUES ('Quiet', 'quiet@test.dev', 'x', 20) RETURNING id`)).rows[0].id;
  group = (await db.query(`INSERT INTO groups (name) VALUES ('Morning runners') RETURNING id`)).rows[0].id;
  await db.end();

  const origErr = console.error;
  console.error = () => {};
  let studioReady, schemaReady;
  ({ app, pool, schemaReady, studioReady, ...server } = require('../server'));
  await schemaReady;
  await studioReady;
  await new Promise(r => setTimeout(r, 300));
  console.error = origErr;
  console.log = () => {}; // the "[email] Not configured" lines; the outbox has the emails
  await pool.query(`UPDATE studios SET name_he='לורנס ברמן', city_he='ירושלים', location_he='אפרים 2', gender_he='f', slug='laurence-berman' WHERE id=$1`, [studio]);
  await pool.query(`UPDATE users SET email_prefs='{"bookings":false,"reminders":false,"messages":true}' WHERE id=$1`, [quiet]);
});

after(async () => { await pool?.end(); });
beforeEach(() => { outbox.length = 0; });

const newClass = async (hours, cost = 0, name = 'Shiatsu, deep; relax') =>
  (await pool.query('INSERT INTO classes (studio_id, name, datetime, credit_cost, capacity) VALUES ($1,$2,$3,$4,10) RETURNING id',
    [studio, name, hoursFromNow(hours), cost])).rows[0].id;
const newSlot = async (hours, cost = 0, notes = null) =>
  (await pool.query('INSERT INTO appointment_slots (studio_id, datetime, duration_minutes, capacity, credit_cost, notes) VALUES ($1,$2,45,1,$3,$4) RETURNING id',
    [studio, hoursFromNow(hours), cost, notes])).rows[0].id;
const waitForEmails = async (n) => { for (let i = 0; i < 50 && outbox.length < n; i++) await new Promise(r => setTimeout(r, 20)); };

// ---- the calendar file itself ----

test('calendar file: escaped, folded, UTC, and nothing in a name can add its own lines', () => {
  const start = new Date('2026-12-20T07:30:00Z');
  const props = parseICS(buildICS({
    uid: 'x-1', summary: 'Yoga, stretch; \\ breathe\r\nATTENDEE:evil@x.dev', start, end: new Date(start.getTime() + 45 * 60000),
    location: 'Efraim 2, Jerusalem', description: 'א'.repeat(120), url: 'https://site.test/studios/a',
  }));
  assert.equal(props.SUMMARY, 'Yoga\\, stretch\\; \\\\ breathe\\nATTENDEE:evil@x.dev');
  assert.equal(props.ATTENDEE, undefined, 'the CRLF in the name did not start a new property');
  assert.equal(props.LOCATION, 'Efraim 2\\, Jerusalem');
  assert.equal(props.DESCRIPTION, 'א'.repeat(120), 'long Hebrew folded on character boundaries and joined back intact');
  assert.equal(props.DTSTART, '20261220T073000Z');
  assert.equal(props.DTEND, '20261220T081500Z');
  assert.equal(props.UID, 'x-1@fitflex.nadavhardof.com');
  assert.equal(icsText('a,b'), 'a\\,b');
  const g = new URL(googleCalendarUrl({ summary: 'A & B', start, end: start, location: 'Efraim 2' }));
  assert.equal(g.searchParams.get('dates'), '20261220T073000Z/20261220T073000Z');
  assert.equal(g.searchParams.get('text'), 'A & B');
});

// ---- classes ----

test('class booked: member and studio each get a confirmation with a calendar file and Google link', async () => {
  const cls = await newClass(72, 0);
  const r = await request(app).post('/api/book').set(auth(member, 'user')).send({ class_id: cls });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  await waitForEmails(2);
  const [mine] = to('dana@test.dev');
  const [theirs] = to('laurence@test.dev');
  assert.equal(mine.subject, 'Booking confirmed: Shiatsu, deep; relax');
  assert.equal(theirs.subject, 'New booking: Shiatsu, deep; relax — Dana');

  const start = (await pool.query('SELECT datetime FROM classes WHERE id=$1', [cls])).rows[0].datetime;
  const m = parseICS(mine.ics.content);
  const s = parseICS(theirs.ics.content);
  assert.equal(m.DTSTART, icsTime(start));
  assert.equal(m.SUMMARY, 'Shiatsu\\, deep\\; relax @ Laurence Berman');
  assert.equal(m.LOCATION, 'Efraim 2\\, Jerusalem');
  assert.equal(s.UID, `class-${cls}@fitflex.nadavhardof.com`, "the studio's event is the class: one event however many book");
  assert.notEqual(m.UID, s.UID);
  for (const e of [mine, theirs]) {
    assert.match(e.html, /calendar\.google\.com\/calendar\/render\?action=TEMPLATE/);
    assert.match(e.html, /#d55f1f/);
  }
  assert.doesNotMatch(mine.html, /Credits used/, 'a free class says nothing about credits');
});

test('class cancelled: both are told; credits refunded and mentioned only when paid', async () => {
  const cls = await newClass(72, 2);
  await request(app).post('/api/book').set(auth(member, 'user')).send({ class_id: cls });
  const id = (await pool.query('SELECT id FROM bookings WHERE class_id=$1 AND user_id=$2', [cls, member])).rows[0].id;
  const before = await credits(member);
  await waitForEmails(2);
  outbox.length = 0;
  assert.equal((await request(app).delete(`/api/bookings/${id}`).set(auth(member, 'user'))).status, 200);
  await waitForEmails(2);
  assert.equal(await credits(member), before + 2);
  assert.match(to('dana@test.dev')[0].html, /2 credits<\/strong> have been refunded/);
  assert.equal(to('laurence@test.dev')[0].subject, 'Cancellation: Shiatsu, deep; relax — Dana');
});

test('booking emails turned off: the member gets none, the studio still does', async () => {
  const cls = await newClass(72);
  await request(app).post('/api/book').set(auth(quiet, 'user')).send({ class_id: cls });
  await waitForEmails(1);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(to('quiet@test.dev').length, 0);
  assert.equal(to('laurence@test.dev').length, 1);
});

test('class reminders: once per booking (also on the next hourly run), not when booked last-minute or opted out', async () => {
  await pool.query('DELETE FROM bookings');
  const soon = await newClass(23.5);
  const lastMinute = await newClass(5);
  const far = await newClass(40);
  const book = (cls, user, hoursAgo = 48) => pool.query(
    `INSERT INTO bookings (user_id, class_id, credits_paid, timestamp) VALUES ($1,$2,0, now() - $3::float * interval '1 hour')`, [user, cls, hoursAgo]);
  await book(soon, member);
  await book(soon, memberHe);
  await book(soon, quiet);
  await book(lastMinute, member, 1);
  await book(far, member);
  assert.equal(await server.sendClassReminders(), 2);
  assert.deepEqual(outbox.map(m => m.to).sort(), ['dana@test.dev', 'noa@test.dev']);
  assert.equal(outbox[0].subject, 'Reminder: Shiatsu, deep; relax is tomorrow');
  // The next hour the class is still inside the window: before, everyone got it twice.
  outbox.length = 0;
  assert.equal(await server.sendClassReminders(), 0);
  assert.equal(outbox.length, 0);
});

test('group event reminders: once per member', async () => {
  await pool.query('INSERT INTO group_members (group_id, user_id) VALUES ($1,$2), ($1,$3), ($1,$4)', [group, member, memberHe, quiet]);
  await pool.query(`INSERT INTO group_events (group_id, title, datetime) VALUES ($1, 'Long run', $2)`, [group, hoursFromNow(24)]);
  assert.equal(await server.sendEventReminders(), 2);
  assert.equal(await server.sendEventReminders(), 0);
  assert.equal(outbox.length, 2);
});

// ---- appointments ----

test('appointment booked: the member (in Hebrew) and the studio each get the appointment for their calendar', async () => {
  const slot = await newSlot(72, 0, 'first visit');
  const r = await request(app).post(`/api/slots/${slot}/book`).set(auth(memberHe, 'user')).send({ lang: 'he' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const [mine] = to('noa@test.dev');
  const [theirs] = to('laurence@test.dev');
  assert.equal(mine.subject, 'התור שלך אצל לורנס ברמן נקבע');
  assert.match(mine.html, /dir="rtl"/);
  assert.match(mine.html, /הוספה ליומן Google/);
  assert.match(mine.html, /\/he\/studios\/laurence-berman"/, 'link to her Hebrew page');
  const start = (await pool.query('SELECT datetime FROM appointment_slots WHERE id=$1', [slot])).rows[0].datetime;
  const m = parseICS(mine.ics.content);
  assert.equal(m.SUMMARY, 'טיפול אצל לורנס ברמן');
  assert.equal(m.LOCATION, 'אפרים 2\\, ירושלים');
  assert.equal(m.DTSTART, icsTime(start));
  assert.equal(m.DTEND, icsTime(new Date(start).getTime() + 45 * 60000), '45-minute session');

  assert.match(theirs.subject, /^New appointment: .+ — נועה$/);
  const s = parseICS(theirs.ics.content);
  assert.equal(s.SUMMARY, 'נועה (FitFlex)');
  assert.equal(s.DESCRIPTION, 'Booked on FitFlex. Notes: first visit');
  assert.equal(s.DTSTART, m.DTSTART);
  assert.match(theirs.html, /Add to Google Calendar/);
});

test('appointment cancelled by the member: the studio is told, the member gets a copy', async () => {
  const slot = await newSlot(72, 1);
  await request(app).post(`/api/slots/${slot}/book`).set(auth(member, 'user')).send({ lang: 'en' });
  outbox.length = 0;
  assert.equal((await request(app).delete(`/api/slots/${slot}/book`).set(auth(member, 'user'))).status, 200);
  assert.match(to('laurence@test.dev')[0].subject, /^Appointment cancelled: .+ — Dana$/);
  assert.match(to('dana@test.dev')[0].html, /1 credit refunded/);
  const note = await pool.query(`SELECT title FROM notifications WHERE recipient_type='studio' AND recipient_id=$1 AND type='cancellation' AND title='Appointment cancelled'`, [studio]);
  assert.equal(note.rows.length, 1);
});

test('studio deletes a booked slot: the member is refunded and told, in their language', async () => {
  const slot = await newSlot(72, 3);
  await request(app).post(`/api/slots/${slot}/book`).set(auth(memberHe, 'user')).send({ lang: 'he' });
  const before = await credits(memberHe);
  outbox.length = 0;
  const r = await request(app).delete(`/api/slots/${slot}`).set(auth(studio, 'studio'));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.cancelled, 1);
  assert.equal(await credits(memberHe), before + 3, 'credits refunded (before, they were lost)');
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].to, 'noa@test.dev');
  assert.equal(outbox[0].subject, 'לורנס ברמן ביטלה את התור שלך');
  assert.match(outbox[0].html, /3 קרדיטים הוחזרו/);
});

test('no email template is left in the old blue', () => {
  for (const f of ['server.js', 'studio-profile.js', 'email-kit.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.doesNotMatch(src, /#2563eb|#f0f7ff/i, f);
  }
});
