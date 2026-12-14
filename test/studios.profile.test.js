// Studio profile 2.0 (studio-profile.js): hours, sessions, treatment styles, languages, access,
// contact buttons, and the appointment emails. Needs a local Postgres; uses its own
// throwaway `fitflex_profile_test` DB.
const ADMIN_URL = process.env.TEST_PG_ADMIN_URL || 'postgresql://localhost:5432/postgres';
const TEST_DB = 'fitflex_profile_test';
process.env.DATABASE_URL = (() => { const u = new URL(ADMIN_URL); u.pathname = `/${TEST_DB}`; return u.toString(); })();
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
const {
  cleanProfileFields, cleanOpeningHours, calendarHours, normalisePhone, bookingLang, reminderEmail, studioBookingEmail,
} = require('../studio-profile');

let app, pool, studioProfile, laurence, naomie, member, memberHe, optedOut;
const logged = [];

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
  laurence = (await db.query(`INSERT INTO studios (name, email, password, location, phone) VALUES ('Laurence Berman', 'laurence@test.dev', 'x', 'Efraim 2', '02-555-1234') RETURNING id`)).rows[0].id;
  naomie = (await db.query(`INSERT INTO studios (name, email, password) VALUES ('Naomie Studio', 'n@test.dev', 'x') RETURNING id`)).rows[0].id;
  member = (await db.query(`INSERT INTO users (name, email, password, credits) VALUES ('Dana <b>', 'dana@test.dev', 'x', 20) RETURNING id`)).rows[0].id;
  memberHe = (await db.query(`INSERT INTO users (name, email, password, credits) VALUES ('נועה', 'noa@test.dev', 'x', 20) RETURNING id`)).rows[0].id;
  optedOut = (await db.query(`INSERT INTO users (name, email, password, credits) VALUES ('Quiet', 'quiet@test.dev', 'x', 20) RETURNING id`)).rows[0].id;
  await db.end();

  const origErr = console.error;
  console.error = () => {};
  let studioReady, schemaReady;
  ({ app, pool, schemaReady, studioReady, studioProfile } = require('../server'));
  await schemaReady;
  await studioReady;
  await new Promise(r => setTimeout(r, 300));
  console.error = origErr;
  await pool.query(`UPDATE users SET email_prefs='{"bookings":true,"reminders":false,"messages":true}' WHERE id=$1`, [optedOut]);
  // sendEmail logs instead of sending when RESEND_API_KEY is empty: capture those lines.
  const origLog = console.log;
  console.log = (...a) => { const s = a.join(' '); if (s.startsWith('[email]')) logged.push(s); else origLog(...a); };
});

after(async () => { await pool?.end(); });

const patch = (body, id = laurence, who = auth(laurence, 'studio')) =>
  request(app).patch(`/api/studios/${id}`).set(who).send(body);

// ---- validation (pure) ----

test('opening hours: valid weeks are normalised; every bad shape is refused', () => {
  const ok = cleanOpeningHours({ sun: [['14:00', '19:00'], ['09:00', '12:30']], fri: [['08:00', '13:00']], thu: [['18:00', '24:00']] });
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.hours.sun, [['09:00', '12:30'], ['14:00', '19:00']], 'sorted by start');
  assert.deepEqual(ok.hours.sat, [], 'days not given are closed');
  assert.deepEqual(Object.keys(ok.hours), ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']);
  assert.deepEqual(cleanOpeningHours({}), { hours: null }, 'no ranges at all = not set');
  assert.deepEqual(cleanOpeningHours({ sun: [] }), { hours: null });
  assert.deepEqual(cleanOpeningHours(null), { hours: null });
  for (const bad of [
    [], 'mon 9-5', { monday: [['09:00', '17:00']] }, { mon: [['9:00', '17:00']] }, { mon: [['09:00', '17:60']] },
    { mon: [['25:00', '26:00']] }, { mon: [['17:00', '09:00']] }, { mon: [['09:00', '09:00']] },
    { mon: [['24:00', '24:00']] }, { mon: [['09:00', '12:00'], ['11:00', '14:00']] },
    { mon: [['08:00', '09:00'], ['10:00', '11:00'], ['12:00', '13:00']] }, { mon: [['09:00']] },
    { mon: [[9, 17]] }, { mon: 'closed' }, { __proto__: { mon: [] }, constructor: [] },
  ]) {
    assert.ok(cleanOpeningHours(bad).error, JSON.stringify(bad));
  }
  assert.ok(cleanOpeningHours({ mon: [['09:00', '12:00'], ['12:00', '14:00']] }).hours, 'touching ranges are fine');
});

test('the appointment calendar range comes from the widest weekly range', () => {
  assert.deepEqual(calendarHours({ sun: [['09:30', '12:00'], ['15:00', '19:15']], fri: [['08:00', '13:00']] }), { opening_hour: 8, closing_hour: 20 });
  assert.deepEqual(calendarHours({ mon: [['18:00', '24:00']] }), { opening_hour: 18, closing_hour: 24 });
  assert.equal(calendarHours(null), null);
});

test('phone numbers: Israeli 05X becomes +9725X; junk is refused', () => {
  assert.equal(normalisePhone('050-123 4567'), '+972501234567');
  assert.equal(normalisePhone('(052) 765-4321'), '+972527654321');
  assert.equal(normalisePhone('+972 50 123 4567'), '+972501234567');
  assert.equal(normalisePhone('+972 050 123 4567'), '+972501234567');
  assert.equal(normalisePhone('00972501234567'), '+972501234567');
  assert.equal(normalisePhone('972501234567'), '+972501234567');
  assert.equal(normalisePhone('+33 6 12 34 56 78'), '+33612345678');
  assert.equal(normalisePhone('02-555-1234'), '+97225551234');
  for (const bad of ['12345', 'call me', '+0123456789', '050-12', '+972 50 123 4567 ext 9', '<script>']) {
    assert.equal(normalisePhone(bad), null, bad);
  }
});

test('cleanProfileFields: sessions, styles, languages, contact, text limits', () => {
  const ok = cleanProfileFields({
    session_minutes: [60, 45, 60], service_details: { shiatsu: { en: ' Zen shiatsu ', he: '' }, massage: null },
    languages: [{ code: 'he', level: 'fluent' }, { code: 'fr', level: 'fluent' }, { code: 'he', level: 'conversational' }],
    contact: { whatsapp: '050-123-4567', show_whatsapp: true, email: 'hi@laurence.test', show_email: false },
    bring: '  Loose clothes ', step_free: false, floor: '',
  });
  assert.equal(ok.error, undefined, ok.error);
  assert.deepEqual(ok.fields.session_minutes, [60, 45], 'deduped, order kept (first = default)');
  assert.deepEqual(JSON.parse(ok.fields.service_details), { shiatsu: { en: 'Zen shiatsu' } });
  assert.deepEqual(JSON.parse(ok.fields.languages), [{ code: 'he', level: 'fluent' }, { code: 'fr', level: 'fluent' }]);
  assert.deepEqual(JSON.parse(ok.fields.contact), { whatsapp: '+972501234567', email: 'hi@laurence.test', show_whatsapp: true, show_phone: false, show_email: false });
  assert.equal(ok.fields.bring, 'Loose clothes');
  assert.equal(ok.fields.step_free, false);
  assert.equal(ok.fields.floor, null, 'empty clears');
  assert.deepEqual(cleanProfileFields({ about: 'x' }), { fields: {} }, 'unrelated keys ignored');

  for (const bad of [
    { session_minutes: [10] }, { session_minutes: [241] }, { session_minutes: [30, 45, 60, 75, 90, 120, 150] },
    { session_minutes: [45.5] }, { session_minutes: '60' },
    { service_details: { evil: { en: 'x' } } }, { service_details: { shiatsu: { en: 'x'.repeat(121) } } },
    { service_details: { shiatsu: 'zen' } }, { service_details: [] },
    { languages: [{ code: 'xx', level: 'fluent' }] }, { languages: [{ code: 'he', level: 'native' }] }, { languages: 'he' },
    { contact: { whatsapp: 'nope', show_whatsapp: true } }, { contact: { show_whatsapp: true } },
    { contact: { email: 'not-an-email', show_email: true } }, { contact: { show_email: true } },
    { contact: { show_phone: 'yes' } }, { contact: 'x' },
    { bring: 'x'.repeat(301) }, { access_notes_he: 'x'.repeat(301) }, { parking: 5 }, { step_free: 'yes' },
    { neighbourhood_he: 'x'.repeat(61) }, { floor_he: 'x'.repeat(61) }, { opening_hours: { mon: [['10:00', '09:00']] } },
  ]) {
    assert.ok(cleanProfileFields(bad).error, JSON.stringify(bad));
  }
});

test('bookingLang: the app\'s choice, then Accept-Language, else unknown', () => {
  assert.equal(bookingLang({ body: { lang: 'he' }, headers: {} }), 'he');
  assert.equal(bookingLang({ body: {}, headers: { 'accept-language': 'he-IL,he;q=0.9' } }), 'he');
  assert.equal(bookingLang({ body: {}, headers: { 'accept-language': 'en-US' } }), 'en');
  assert.equal(bookingLang({ body: { lang: 'xx' }, headers: { 'accept-language': 'fr-FR' } }), null);
});

// ---- the API ----

test('a studio that sets nothing: the page data has the new fields empty and no contact', async () => {
  const r = await request(app).get('/api/studio-pages/naomie-studio');
  assert.equal(r.status, 200);
  const s = r.body.studio;
  assert.equal(s.opening_hours, null);
  assert.deepEqual(s.session_minutes, []);
  assert.equal(s.languages, null);
  assert.equal(s.step_free, null);
  assert.deepEqual(s.contact, {});
  assert.equal(s.contact_settings, undefined);
});

test('the studio saves its whole profile; weekly hours also set the calendar range', async () => {
  const body = {
    opening_hours: { sun: [['09:00', '13:00'], ['15:00', '19:30']], mon: [['09:00', '19:00']], fri: [['08:00', '13:00']], sat: [] },
    opening_hour: 3, closing_hour: 4, // ignored: the weekly hours win
    session_minutes: [60, 45],
    service_details: { shiatsu: { en: 'Zen shiatsu, Namikoshi', he: 'שיאצו זן, נמיקושי' } },
    languages: [{ code: 'he', level: 'fluent' }, { code: 'fr', level: 'fluent' }, { code: 'de', level: 'conversational' }],
    bring: 'Loose, comfortable clothes', bring_he: 'בגדים נוחים',
    step_free: true, floor: 'ground', floor_he: 'קומת קרקע', parking: 'Free street parking', parking_he: 'חניה חופשית ברחוב',
    access_notes: 'One small step at the gate', access_notes_he: 'מדרגה קטנה בשער', neighbourhood_he: 'בקעה',
    contact: { whatsapp: '050-123-4567', show_whatsapp: true, show_phone: true, email: 'hi@laurence.test', show_email: false },
  };
  const r = await patch(body);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const s = r.body.studio;
  assert.equal(s.opening_hour, 8);
  assert.equal(s.closing_hour, 20);
  assert.deepEqual(s.opening_hours.sun, [['09:00', '13:00'], ['15:00', '19:30']]);
  assert.deepEqual(s.session_minutes, [60, 45]);
  assert.equal(s.service_details.shiatsu.he, 'שיאצו זן, נמיקושי');
  assert.equal(s.languages.length, 3);
  assert.equal(s.step_free, true);
  assert.equal(s.neighbourhood_he, 'בקעה');
  assert.equal(s.floor_he, 'קומת קרקע');
  // Public: only what is switched on (email is set but off).
  assert.deepEqual(s.contact, { whatsapp: '+972501234567', phone: '02-555-1234' });
  // The studio itself also gets its full settings back.
  assert.equal(s.contact_settings.email, 'hi@laurence.test');
  assert.equal(s.contact_settings.show_email, false);

  const pub = (await request(app).get('/api/studio-pages/laurence-berman')).body.studio;
  assert.deepEqual(pub.contact, { whatsapp: '+972501234567', phone: '02-555-1234' });
  assert.equal(pub.contact_settings, undefined, 'never on the public page');
  assert.equal(JSON.stringify(pub).includes('hi@laurence.test'), false, 'a switched-off email is not public');

  const own = (await request(app).get(`/api/studios/${laurence}`).set(auth(laurence, 'studio'))).body.studio;
  assert.equal(own.contact_settings.email, 'hi@laurence.test');
  const other = (await request(app).get(`/api/studios/${laurence}`).set(auth(naomie, 'studio'))).body.studio;
  assert.equal(other.contact_settings, undefined);
  const anon = (await request(app).get(`/api/studios/${laurence}`)).body.studio;
  assert.equal(anon.contact_settings, undefined);
});

test('fields not sent are kept; null clears; bad input is a 400 with a clear message', async () => {
  const r = await patch({ bring: '' });
  assert.equal(r.status, 200);
  assert.equal(r.body.studio.bring, null);
  assert.equal(r.body.studio.step_free, true, 'kept');
  assert.deepEqual(r.body.studio.session_minutes, [60, 45], 'kept');

  const bad = await patch({ opening_hours: { fri: [['13:00', '08:00']] } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /opening_hours\.fri: each range must end after it starts/);
  const phone = await patch({ contact: { whatsapp: 'call me', show_whatsapp: true } });
  assert.equal(phone.status, 400);
  assert.match(phone.body.error, /WhatsApp number/);
  // nothing changed by the refused requests
  const s = (await request(app).get('/api/studio-pages/laurence-berman')).body.studio;
  assert.deepEqual(s.opening_hours.fri, [['08:00', '13:00']]);
  assert.equal(s.contact.whatsapp, '+972501234567');

  const cleared = await patch({ opening_hours: null, contact: null });
  assert.equal(cleared.body.studio.opening_hours, null);
  assert.deepEqual(cleared.body.studio.contact, {});
  assert.equal(cleared.body.studio.opening_hour, 8, 'clearing weekly hours leaves the calendar range as it was');
  await patch({ opening_hours: { sun: [['09:00', '19:00']] }, contact: { whatsapp: '0501234567', show_whatsapp: true } });
});

test('only the studio itself can change these fields', async () => {
  assert.equal((await patch({ bring: 'x' }, laurence, auth(naomie, 'studio'))).status, 403);
  assert.equal((await patch({ bring: 'x' }, laurence, auth(laurence, 'user'))).status, 403);
  assert.equal((await request(app).patch(`/api/studios/${laurence}`).send({ bring: 'x' })).status, 401);
});

test('a new slot without a length gets the studio\'s first session length', async () => {
  const s = auth(laurence, 'studio');
  const r = await request(app).post(`/api/studios/${laurence}/slots`).set(s)
    .send({ datetime: new Date(Date.now() + 72 * 3600e3).toISOString(), credit_cost: 1 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.slot.duration_minutes, 60);
  const n = await request(app).post(`/api/studios/${naomie}/slots`).set(auth(naomie, 'studio'))
    .send({ datetime: new Date(Date.now() + 72 * 3600e3).toISOString(), credit_cost: 1 });
  assert.equal(n.body.slot.duration_minutes, 60, 'no session lengths: 60 as before');
  const explicit = await request(app).post(`/api/studios/${laurence}/slots`).set(s)
    .send({ datetime: new Date(Date.now() + 73 * 3600e3).toISOString(), credit_cost: 1, duration_minutes: 90 });
  assert.equal(explicit.body.slot.duration_minutes, 90);
});

// ---- emails ----

async function slotIn(hours, notes = null) {
  const r = await pool.query(
    `INSERT INTO appointment_slots (studio_id, datetime, duration_minutes, capacity, credit_cost, notes)
     VALUES ($1, now() + $2::float * interval '1 hour', 60, 5, 1, $3) RETURNING id`, [laurence, hours, notes]);
  return r.rows[0].id;
}

test('booking a slot emails the studio and the member (in Hebrew), records the member\'s language, keeps credits as before', async () => {
  const slot = await slotIn(48, 'first visit');
  logged.length = 0;
  const before = (await pool.query('SELECT credits FROM users WHERE id=$1', [memberHe])).rows[0].credits;
  const r = await request(app).post(`/api/slots/${slot}/book`).set(auth(memberHe, 'user')).send({ lang: 'he' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal((await pool.query('SELECT credits FROM users WHERE id=$1', [memberHe])).rows[0].credits, before - 1);
  assert.equal((await pool.query('SELECT lang FROM slot_bookings WHERE slot_id=$1 AND user_id=$2', [slot, memberHe])).rows[0].lang, 'he');
  assert.equal(logged.length, 2, logged.join('\n'));
  assert.ok(logged.some(l => /would have sent to noa@test\.dev: התור שלך אצל Laurence Berman נקבע/.test(l)), logged.join('\n'));
  assert.ok(logged.some(l => /would have sent to laurence@test\.dev: New appointment: .+ — נועה/.test(l)), logged.join('\n'));

  // No language sent and none in the headers: unknown (the reminder will be English).
  await request(app).post(`/api/slots/${slot}/book`).set(auth(member, 'user')).set('Accept-Language', '').send({});
  assert.equal((await pool.query('SELECT lang FROM slot_bookings WHERE slot_id=$1 AND user_id=$2', [slot, member])).rows[0].lang, null);
});

test('reminders: 24 h ahead, once only (also on a second run), respecting email prefs', async () => {
  await pool.query('DELETE FROM slot_bookings');
  const soon = await slotIn(23.5);
  const tooSoon = await slotIn(0.5);
  const later = await slotIn(40);
  const past = await slotIn(-5);
  const book = (slot, user, lang = null, createdHoursAgo = 48) => pool.query(
    `INSERT INTO slot_bookings (slot_id, user_id, credits_paid, lang, created_at) VALUES ($1,$2,1,$3, now() - $4::float * interval '1 hour')`,
    [slot, user, lang, createdHoursAgo]);
  await book(soon, member);
  await book(soon, memberHe, 'he');
  await book(soon, optedOut);
  await book(tooSoon, member);
  await book(later, member);
  await book(past, member);
  const lastMinute = await slotIn(5);
  await book(lastMinute, memberHe, 'he', 1); // booked 1 h ago for 5 h from now: no "reminder"

  logged.length = 0;
  assert.equal(await studioProfile.sendAppointmentReminders(), 2);
  assert.equal(logged.length, 2, logged.join('\n'));
  assert.ok(logged.some(l => /dana@test\.dev: Reminder: your appointment at Laurence Berman is tomorrow/.test(l)));
  assert.ok(logged.some(l => /noa@test\.dev: תזכורת: התור שלך אצל Laurence Berman מחר/.test(l)));

  // Run again (next hour, or after a restart): nothing is sent twice.
  logged.length = 0;
  assert.equal(await studioProfile.sendAppointmentReminders(), 0);
  assert.equal(logged.length, 0);
  // Two instances at once: each booking is still claimed by only one of them.
  await pool.query('UPDATE slot_bookings SET reminder_sent_at=NULL WHERE slot_id=$1 AND user_id=$2', [soon, member]);
  const both = await Promise.all([studioProfile.sendAppointmentReminders(), studioProfile.sendAppointmentReminders()]);
  assert.equal(both[0] + both[1], 1);
  const sent = (await pool.query('SELECT user_id FROM slot_bookings WHERE reminder_sent_at IS NOT NULL ORDER BY user_id')).rows.map(r => r.user_id);
  assert.deepEqual(sent, [member, memberHe].sort((a, b) => a - b), 'the opted-out member was not reminded');
});

test('emails: escaped, in the member\'s language, times in Israel time', () => {
  const row = {
    lang: 'he', datetime: '2026-12-15T07:30:00Z', duration_minutes: 45, user_name: '<img src=x onerror=alert(1)>',
    studio_name: 'Laurence <b>', studio_name_he: 'לורנס & שות\'', location: 'Efraim 2', location_he: 'אפרים 2',
    city: 'Jerusalem', city_he: 'ירושלים', slug: 'laurence-berman', notes: '<script>',
  };
  const he = reminderEmail(row, require('../server').esc, 'https://site.test');
  assert.match(he.html, /dir="rtl"/);
  assert.match(he.html, /09:30/, '07:30 UTC is 09:30 in Jerusalem in December');
  assert.match(he.html, /https:\/\/site\.test\/he\/studios\/laurence-berman/);
  assert.doesNotMatch(he.html, /<img src=x/);
  assert.match(he.html, /&lt;img src=x/);
  assert.match(he.html, /לורנס &amp; שות&#39;/);
  assert.equal(he.subject, "תזכורת: התור שלך אצל לורנס & שות' מחר");
  const en = reminderEmail({ ...row, lang: null }, require('../server').esc, 'https://site.test');
  assert.match(en.html, /dir="ltr"/);
  assert.match(en.subject, /^Reminder: your appointment at Laurence <b> is tomorrow$/);
  assert.match(en.html, /Laurence &lt;b&gt;/);
  const studio = studioBookingEmail(row, require('../server').esc);
  assert.doesNotMatch(studio.html, /<script>|<img src=x/);
  assert.match(studio.html, /09:30 \(Israel time\)/);
  assert.equal(studioBookingEmail({ ...row, user_name: 'a\r\nBcc: x' }, require('../server').esc).subject.includes('\n'), false);
});

test('every date the server writes into an email or notification is in Israel time', () => {
  // The server runs in UTC on Render; a toLocale…String without a time zone printed times 2–3 h early.
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const calls = src.match(/toLocale(Date|Time)?String\([^)]*/g) || [];
  assert.ok(calls.length >= 14, `found ${calls.length}`);
  for (const c of calls) assert.match(c, /timeZone: ISRAEL_TZ/, c);
  assert.match(src, /const ISRAEL_TZ = 'Asia\/Jerusalem'/);
  // And what that gives for a winter class at 08:00 UTC:
  const d = new Date('2026-12-15T08:00:00Z');
  assert.equal(d.toLocaleTimeString('en-US', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' }), '10:00 AM');
});

test('contact email cannot carry extra mailto parameters', async () => {
  const { cleanProfileFields } = require('../studio-profile');
  for (const email of ['me@x.com?cc=other.com', 'me@x.com&bcc=a.com', 'me@x.com#x.com', 'me%40x@y.com']) {
    assert.ok(cleanProfileFields({ contact: { email, show_email: true } }).error, email);
  }
  assert.ok(!cleanProfileFields({ contact: { email: 'laurence.b+fitflex@example.co.il', show_email: true } }).error);
});

test('programs and map location', async () => {
  const { cleanProfileFields } = require('../studio-profile');
  const ok = cleanProfileFields({ programs: 'Shikum.Me, Amit', programs_he: 'שיקום.מי, תוכנית עמית', geo: { lat: 31.760706, lng: '35.2197243' } });
  assert.equal(ok.error, undefined);
  assert.equal(ok.fields.programs_he, 'שיקום.מי, תוכנית עמית');
  assert.equal(ok.fields.geo_lat, 31.760706);
  assert.equal(ok.fields.geo_lng, 35.219724);
  assert.deepEqual(cleanProfileFields({ geo: null }).fields, { geo_lat: null, geo_lng: null });
  for (const geo of [{ lat: 'x', lng: 1 }, { lat: 95, lng: 1 }, 'here', { lat: 1 }]) assert.ok(cleanProfileFields({ geo }).error, JSON.stringify(geo));
  assert.ok(cleanProfileFields({ programs: 'x'.repeat(201) }).error);
});
