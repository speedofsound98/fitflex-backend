// Studio profile 2.0: what a client needs to choose and reach a studio, set by the studio.
//
//   opening_hours    JSONB  { sun: [["09:00","18:00"]], …, sat: [] }  (Israeli week, ≤2 ranges a day)
//   session_minutes  INT[]  e.g. {45,60}; the first is the default length of a new appointment slot
//   service_details  JSONB  { shiatsu: { en: "Zen shiatsu", he: "שיאצו זן" } }
//   languages        JSONB  [{ code: "he", level: "fluent" }, …]
//   bring, bring_he, step_free, floor, floor_he, parking, parking_he, access_notes, access_notes_he, neighbourhood_he
//   programs, programs_he  TEXT  programmes/funding accepted (e.g. Shikum.Me)
//   geo_lat, geo_lng  exact location for directions and schema.org geo
//   contact          JSONB  { whatsapp, show_whatsapp, show_phone, email, show_email }
//                           Only what the studio switched on is public (PUBLIC_CONTACT_SQL).
//
// Also the appointment emails: a 24 h reminder to the client (once per booking, recorded in
// slot_bookings.reminder_sent_at) and an email to the studio when a client books a slot.

// studio-public.js requires this file (for PROFILE_PUBLIC_COLS), so its SERVICES list is read lazily.
const services = () => require('./studio-public').SERVICES;
const { BRAND, oneLine, calendarParts } = require('./email-kit');

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const LANGUAGE_CODES = ['he', 'en', 'ar', 'ru', 'fr', 'es', 'de', 'am', 'it', 'pt', 'uk', 'yi', 'ro', 'hu', 'pl', 'nl', 'fa', 'ti'];
const LEVELS = ['fluent', 'conversational'];

const TEXT_LIMITS = {
  bring: 300, bring_he: 300, access_notes: 300, access_notes_he: 300,
  parking: 160, parking_he: 160, floor: 60, floor_he: 60, neighbourhood_he: 60,
  programs: 200, programs_he: 200, // programmes and funding the studio accepts clients through
};

// Public view of `contact`: only the parts the studio switched on. `phone` is the studio's
// existing phone field; show_phone adds a call button for it.
const PUBLIC_CONTACT_SQL = `jsonb_strip_nulls(jsonb_build_object(
  'whatsapp', CASE WHEN contact->>'show_whatsapp' = 'true' THEN contact->>'whatsapp' END,
  'email', CASE WHEN contact->>'show_email' = 'true' THEN contact->>'email' END,
  'phone', CASE WHEN contact->>'show_phone' = 'true' THEN phone END)) AS contact`;

const PROFILE_PUBLIC_COLS = 'opening_hours, session_minutes, service_details, languages, bring, bring_he, ' +
  'step_free, floor, floor_he, parking, parking_he, access_notes, access_notes_he, neighbourhood_he, ' +
  'programs, programs_he, geo_lat, geo_lng, ' + PUBLIC_CONTACT_SQL;

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$|^24:00$/;
const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

// { hours } (normalised: all seven days, ranges sorted) | { hours: null } | { error }
function cleanOpeningHours(v) {
  if (v === null) return { hours: null };
  if (typeof v !== 'object' || Array.isArray(v)) return { error: 'opening_hours must be an object of weekdays' };
  const out = {};
  let any = false;
  for (const k of Object.keys(v)) {
    if (!DAYS.includes(k)) return { error: `opening_hours: unknown day "${String(k).slice(0, 10)}" (use ${DAYS.join(', ')})` };
  }
  for (const day of DAYS) {
    const ranges = v[day] ?? [];
    if (!Array.isArray(ranges) || ranges.length > 2) return { error: `opening_hours.${day}: at most 2 time ranges` };
    const clean = [];
    for (const r of ranges) {
      if (!Array.isArray(r) || r.length !== 2 || !r.every(t => typeof t === 'string' && TIME.test(t))) {
        return { error: `opening_hours.${day}: times must be HH:MM` };
      }
      if (r[0] === '24:00' || toMin(r[0]) >= toMin(r[1])) {
        return { error: `opening_hours.${day}: each range must end after it starts` };
      }
      clean.push([r[0], r[1]]);
    }
    clean.sort((a, b) => toMin(a[0]) - toMin(b[0]));
    if (clean.length === 2 && toMin(clean[1][0]) < toMin(clean[0][1])) {
      return { error: `opening_hours.${day}: the two ranges overlap` };
    }
    if (clean.length) any = true;
    out[day] = clean;
  }
  return { hours: any ? out : null };
}

// The appointment calendar still uses whole-hour opening_hour/closing_hour: the widest range.
function calendarHours(hours) {
  const all = DAYS.flatMap(d => hours?.[d] || []);
  if (!all.length) return null;
  const open = Math.min(...all.map(r => toMin(r[0])));
  const close = Math.max(...all.map(r => toMin(r[1])));
  return { opening_hour: Math.floor(open / 60), closing_hour: Math.min(24, Math.ceil(close / 60)) };
}

// Israeli numbers as people type them (050-123 4567) → +972501234567. Returns null if invalid.
function normalisePhone(v) {
  let s = String(v ?? '').trim().replace(/[\s().-]/g, '');
  if (!s) return '';
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (/^0[2-9]\d{7,8}$/.test(s)) s = '+972' + s.slice(1);
  else if (/^972\d{8,9}$/.test(s)) s = '+' + s;
  if (!/^\+[1-9]\d{7,14}$/.test(s)) return null;
  if (s.startsWith('+9720')) s = '+972' + s.slice(5); // +972 0501… → +972501…
  return s;
}

const EMAIL = /^[^\s@<>()",;:?&#/%=]+@[^\s@<>()",;:?&#/%=]+\.[a-z]{2,}$/i; // no ? & # / % =: they would change a mailto: link

function cleanContact(v) {
  if (v === null) return { contact: null };
  if (typeof v !== 'object' || Array.isArray(v)) return { error: 'contact must be an object' };
  const out = {};
  if (v.whatsapp != null && v.whatsapp !== '') {
    const n = normalisePhone(v.whatsapp);
    if (!n) return { error: 'WhatsApp number: use an international number, e.g. +972 50 123 4567, or an Israeli 05X number' };
    out.whatsapp = n;
  }
  if (v.email != null && String(v.email).trim() !== '') {
    const e = String(v.email).trim();
    if (e.length > 254 || !EMAIL.test(e)) return { error: 'Contact email is not a valid address' };
    out.email = e;
  }
  for (const k of ['show_whatsapp', 'show_phone', 'show_email']) {
    if (k in v && typeof v[k] !== 'boolean') return { error: `contact.${k} must be true or false` };
    out[k] = v[k] === true;
  }
  if (out.show_whatsapp && !out.whatsapp) return { error: 'Add a WhatsApp number to show the WhatsApp button' };
  if (out.show_email && !out.email) return { error: 'Add an email address to show the email button' };
  return { contact: out };
}

// Validates the profile fields in a PATCH body. Returns { error } or { fields } (values ready
// for SQL: JSON fields already stringified). Fields not in the body are left out.
function cleanProfileFields(body) {
  const fields = {};
  for (const [k, max] of Object.entries(TEXT_LIMITS)) {
    if (!(k in body)) continue;
    const v = body[k];
    if (v !== null && typeof v !== 'string') return { error: `${k} must be text` };
    const t = (v || '').trim();
    if (t.length > max) return { error: `${k} is too long (max ${max} characters)` };
    fields[k] = t || null;
  }
  if ('step_free' in body) {
    if (body.step_free !== null && typeof body.step_free !== 'boolean') return { error: 'step_free must be true, false or null' };
    fields.step_free = body.step_free;
  }
  if ('opening_hours' in body) {
    const r = cleanOpeningHours(body.opening_hours);
    if (r.error) return { error: r.error };
    fields.opening_hours = r.hours ? JSON.stringify(r.hours) : null;
    const cal = calendarHours(r.hours);
    if (cal) Object.assign(fields, cal);
  }
  if ('session_minutes' in body) {
    const s = body.session_minutes ?? [];
    if (!Array.isArray(s) || s.length > 6 || !s.every(n => Number.isInteger(n) && n >= 15 && n <= 240)) {
      return { error: 'Session lengths: up to 6 whole numbers of minutes between 15 and 240' };
    }
    fields.session_minutes = [...new Set(s)];
  }
  if ('service_details' in body) {
    const d = body.service_details;
    if (d !== null && (typeof d !== 'object' || Array.isArray(d))) return { error: 'service_details must be an object' };
    const out = {};
    for (const [svc, texts] of Object.entries(d || {})) {
      if (!services().includes(svc)) return { error: `service_details: unknown service "${String(svc).slice(0, 30)}"` };
      if (texts === null) continue;
      if (typeof texts !== 'object' || Array.isArray(texts)) return { error: `service_details.${svc} must be { en, he }` };
      const entry = {};
      for (const lang of ['en', 'he']) {
        const v = texts[lang];
        if (v == null) continue;
        if (typeof v !== 'string') return { error: `service_details.${svc}.${lang} must be text` };
        const t = v.trim();
        if (t.length > 120) return { error: `Treatment style for ${svc} is too long (max 120 characters)` };
        if (t) entry[lang] = t;
      }
      if (Object.keys(entry).length) out[svc] = entry;
    }
    fields.service_details = Object.keys(out).length ? JSON.stringify(out) : null;
  }
  if ('languages' in body) {
    const l = body.languages ?? [];
    if (!Array.isArray(l) || l.length > LANGUAGE_CODES.length) return { error: 'languages must be a list' };
    const seen = new Set();
    const out = [];
    for (const x of l) {
      if (!x || typeof x !== 'object' || !LANGUAGE_CODES.includes(x.code) || !LEVELS.includes(x.level)) {
        return { error: `languages: each needs a code from the list (${LANGUAGE_CODES.join(', ')}) and a level (fluent or conversational)` };
      }
      if (seen.has(x.code)) continue;
      seen.add(x.code);
      out.push({ code: x.code, level: x.level });
    }
    fields.languages = out.length ? JSON.stringify(out) : null;
  }
  // The studio's exact spot, for directions and for Google: { lat, lng } or null.
  if ('geo' in body) {
    const g = body.geo;
    if (g === null) { fields.geo_lat = null; fields.geo_lng = null; } else {
      const lat = g && Number(g.lat);
      const lng = g && Number(g.lng);
      if (typeof g !== 'object' || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        return { error: 'Map location: use two numbers, e.g. 31.7607, 35.2197' };
      }
      fields.geo_lat = Math.round(lat * 1e6) / 1e6;
      fields.geo_lng = Math.round(lng * 1e6) / 1e6;
    }
  }
  if ('contact' in body) {
    const r = cleanContact(body.contact);
    if (r.error) return { error: r.error };
    fields.contact = r.contact ? JSON.stringify(r.contact) : null;
  }
  return { fields };
}

// ---- Emails ----

const TZ = 'Asia/Jerusalem';
const normLang = (l) => (String(l || '').toLowerCase().startsWith('he') ? 'he' : 'en');

// The language a member booked in: the app sends it; otherwise Accept-Language; else unknown.
function bookingLang(req) {
  const b = req.body?.lang;
  if (b === 'he' || b === 'en') return b;
  const h = String(req.headers?.['accept-language'] || '').trim().toLowerCase();
  if (h.startsWith('he') || h.startsWith('iw')) return 'he';
  if (h.startsWith('en')) return 'en';
  return null;
}

function when(datetime, lang) {
  const d = new Date(datetime);
  const locale = lang === 'he' ? 'he-IL' : 'en-GB';
  return {
    date: d.toLocaleDateString(locale, { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' }),
    time: d.toLocaleTimeString(locale, { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }),
  };
}

const box = (rows) => `
      <div style="background:${BRAND.soft};border-radius:12px;padding:16px;margin:16px 0">${rows.filter(Boolean).join('')}
      </div>`;
const line = (html, last = false) => `
        <p style="margin:0${last ? '' : ' 0 4px'};color:#555">${html}</p>`;
const footer = `
      <hr style="border:none;border-top:1px solid #eee;margin:24px 0">
      <p style="color:#aaa;font-size:12px">FitFlex</p>`;

// The studio's name, address and page in the member's language.
function studioIn(row, he, siteUrl) {
  return {
    studio: (he && row.studio_name_he) || row.studio_name,
    address: [(he && row.location_he) || row.location, (he && row.city_he) || row.city].filter(Boolean).join(', '),
    page: row.slug && siteUrl ? `${siteUrl}${he ? '/he' : ''}/studios/${encodeURIComponent(row.slug)}` : null,
  };
}

// The appointment as a calendar event, for the member or for the studio.
function appointmentEvent(row, side, siteUrl) {
  const he = side === 'member' && normLang(row.lang) === 'he';
  const { studio, address, page } = studioIn(row, he, siteUrl);
  const start = new Date(row.datetime);
  const end = new Date(start.getTime() + (Number(row.duration_minutes) || 60) * 60000);
  return side === 'member'
    ? { uid: `slot-${row.slot_id}-user-${row.user_id}`, summary: he ? `טיפול אצל ${studio}` : `Appointment at ${studio}`,
        start, end, location: address || studio, description: page || 'Booked on FitFlex.', url: page }
    : { uid: `slot-${row.slot_id}-studio-${row.user_id}`, summary: `${row.user_name} (FitFlex)`,
        start, end, location: [row.location, row.city].filter(Boolean).join(', ') || row.studio_name,
        description: row.notes ? `Booked on FitFlex. Notes: ${row.notes}` : 'Booked on FitFlex.' };
}

function reminderEmail(row, esc, siteUrl) {
  const he = normLang(row.lang) === 'he';
  const studio = (he && row.studio_name_he) || row.studio_name;
  const address = [(he && row.location_he) || row.location, (he && row.city_he) || row.city].filter(Boolean).join(', ');
  const { date, time } = when(row.datetime, he ? 'he' : 'en');
  const page = row.slug ? `${siteUrl}${he ? '/he' : ''}/studios/${encodeURIComponent(row.slug)}` : null;
  const t = he ? {
    subject: `תזכורת: התור שלך אצל ${studio} מחר`, hi: `שלום ${esc(row.user_name)},`,
    line: 'זו תזכורת לתור שלך מחר:', minutes: `${row.duration_minutes} דקות`, page: 'לדף הסטודיו',
    cancel: 'לא תוכלו להגיע? אפשר לבטל מדף הסטודיו כדי לפנות את המקום.',
  } : {
    subject: `Reminder: your appointment at ${studio} is tomorrow`, hi: `Hi ${esc(row.user_name)},`,
    line: 'A reminder about your appointment tomorrow:', minutes: `${row.duration_minutes} min`, page: 'Studio page',
    cancel: "Can't make it? You can cancel from the studio page so someone else can take the slot.",
  };
  const html = `
    <div dir="${he ? 'rtl' : 'ltr'}" lang="${he ? 'he' : 'en'}" style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">
      <h2 style="color:${BRAND.accent}">⏰ ${esc(studio)}</h2>
      <p>${t.hi}</p>
      <p>${t.line}</p>
      <div style="background:${BRAND.soft};border-radius:12px;padding:16px;margin:16px 0">
        <p style="margin:0 0 6px"><strong>${esc(studio)}</strong></p>
        <p style="margin:0 0 4px;color:#555">📅 ${esc(date)}</p>
        <p style="margin:0 0 4px;color:#555">🕐 <span dir="ltr">${esc(time)}</span> · ${esc(t.minutes)}</p>
        ${address ? `<p style="margin:0;color:#555">📍 ${esc(address)}</p>` : ''}
      </div>
      ${page ? `<p><a href="${esc(page)}" style="color:${BRAND.accent}">${t.page}</a></p>` : ''}
      <p style="color:#888;font-size:13px">${t.cancel}</p>
      <hr style="border:none;border-top:1px solid #eee;margin:24px 0">
      <p style="color:#aaa;font-size:12px">FitFlex</p>
    </div>`;
  return { subject: oneLine(t.subject), html };
}

// To the member when they book: in their language, with the appointment to add to a calendar.
function memberBookingEmail(row, esc, siteUrl) {
  const he = normLang(row.lang) === 'he';
  const { studio, address, page } = studioIn(row, he, siteUrl);
  const { date, time } = when(row.datetime, he ? 'he' : 'en');
  const cal = calendarParts(appointmentEvent(row, 'member', siteUrl), { lang: he ? 'he' : 'en', esc, filename: 'appointment.ics' });
  const t = he ? {
    subject: `התור שלך אצל ${studio} נקבע`, hi: `שלום ${esc(row.user_name)},`, line: 'התור שלך נקבע:',
    minutes: `${row.duration_minutes} דקות`, page: 'לדף הסטודיו', cancel: 'לא תוכלו להגיע? אפשר לבטל מדף הסטודיו.',
  } : {
    subject: `Your appointment at ${studio} is booked`, hi: `Hi ${esc(row.user_name)},`, line: 'Your appointment is booked:',
    minutes: `${row.duration_minutes} min`, page: 'Studio page', cancel: "Can't make it? You can cancel from the studio page.",
  };
  const html = `
    <div dir="${he ? 'rtl' : 'ltr'}" lang="${he ? 'he' : 'en'}" style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">
      <h2 style="color:${BRAND.accent}">✅ ${esc(studio)}</h2>
      <p>${t.hi}</p>
      <p>${t.line}</p>${box([
        `\n        <p style="margin:0 0 6px"><strong>${esc(studio)}</strong></p>`,
        line(`📅 ${esc(date)}`),
        line(`🕐 <span dir="ltr">${esc(time)}</span> · ${esc(t.minutes)}`, !address),
        address && line(`📍 ${esc(address)}`, true),
      ])}${cal.button}
      ${page ? `<p><a href="${esc(page)}" style="color:${BRAND.accent}">${t.page}</a></p>` : ''}
      <p style="color:#888;font-size:13px">${t.cancel}</p>${footer}
    </div>`;
  return { subject: oneLine(t.subject), html, ics: cal.ics };
}

// To the studio. Studios have no language setting yet, so this one is in English.
function studioBookingEmail(row, esc) {
  const { date, time } = when(row.datetime, 'en');
  const cal = calendarParts(appointmentEvent(row, 'studio'), { esc, filename: 'appointment.ics' });
  const html = `
    <div style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">
      <h2 style="color:${BRAND.accent}">New appointment booked</h2>
      <p><strong>${esc(row.user_name)}</strong> booked an appointment with ${esc(row.studio_name)}.</p>${box([
        line(`📅 ${esc(date)}`),
        line(`🕐 ${esc(time)} (Israel time) · ${esc(row.duration_minutes)} min`, !row.notes),
        row.notes && line(`📝 ${esc(row.notes)}`, true),
      ])}${cal.button}
      <p style="color:#888;font-size:13px">You can message the client from FitFlex.</p>${footer}
    </div>`;
  return { subject: oneLine(`New appointment: ${date} ${time} — ${row.user_name}`), html, ics: cal.ics };
}

// A cancelled appointment. by 'member': to the studio (and a copy to the member);
// by 'studio': to the member.
function cancellationEmail(row, to, by, esc, siteUrl) {
  const he = to === 'member' && normLang(row.lang) === 'he';
  const { studio } = studioIn(row, he, siteUrl);
  const { date, time } = when(row.datetime, he ? 'he' : 'en');
  const credits = Number(row.credits) || 0;
  let subject, intro;
  if (to === 'studio') {
    subject = `Appointment cancelled: ${date} ${time} — ${row.user_name}`;
    intro = `<strong>${esc(row.user_name)}</strong> cancelled their appointment with ${esc(row.studio_name)}.`;
  } else if (by === 'studio') {
    const cancelled = { f: 'ביטלה', m: 'ביטל' }[row.gender_he] || 'ביטלו';
    subject = he ? `${studio} ${cancelled} את התור שלך` : `${studio} cancelled your appointment`;
    intro = he ? `${esc(studio)} ${cancelled} את התור שלך:` : `${esc(studio)} cancelled your appointment:`;
  } else {
    subject = he ? `התור שלך אצל ${studio} בוטל` : `Your appointment at ${studio} is cancelled`;
    intro = he ? 'ביטלת את התור:' : 'You cancelled your appointment:';
  }
  const refund = to === 'member' && credits > 0
    ? `<p style="color:#555">${he ? `${credits} קרדיטים הוחזרו לחשבון שלך.` : `${credits} credit${credits !== 1 ? 's' : ''} refunded to your account.`}</p>` : '';
  const note = to === 'member'
    ? (he ? 'אם הוספת את התור ליומן, אפשר למחוק אותו משם.' : 'If you added it to your calendar, you can delete it there.')
    : 'The slot is open for booking again. If you added it to your calendar, you can delete it there.';
  const html = `
    <div dir="${he ? 'rtl' : 'ltr'}" lang="${he ? 'he' : 'en'}" style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">
      <h2 style="color:${BRAND.danger}">${he ? 'התור בוטל' : 'Appointment cancelled'}</h2>
      <p>${intro}</p>
      <div style="background:${BRAND.dangerSoft};border-radius:12px;padding:16px;margin:16px 0">
        <p style="margin:0 0 4px;color:#555">📅 ${esc(date)}</p>
        <p style="margin:0;color:#555">🕐 <span dir="ltr">${esc(time)}</span>${to === 'studio' ? ' (Israel time)' : ''} · ${esc(row.duration_minutes)} ${he ? 'דקות' : 'min'}</p>
      </div>${refund}
      <p style="color:#888;font-size:13px">${note}</p>${footer}
    </div>`;
  return { subject: oneLine(subject), html };
}

function registerStudioProfile({ query, sendEmail, esc, siteUrl }) {
  const site = String(siteUrl || 'https://fitflex.nadavhardof.com').replace(/\/+$/, '');

  const ready = (async () => {
    for (const sql of [
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS opening_hours JSONB',
      `ALTER TABLE studios ADD COLUMN IF NOT EXISTS session_minutes INT[] NOT NULL DEFAULT '{}'`,
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS service_details JSONB',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS languages JSONB',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS bring TEXT',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS bring_he TEXT',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS step_free BOOLEAN',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS floor TEXT',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS floor_he TEXT',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS parking TEXT',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS parking_he TEXT',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS access_notes TEXT',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS access_notes_he TEXT',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS neighbourhood_he TEXT',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS contact JSONB',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS programs TEXT',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS programs_he TEXT',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS geo_lat DOUBLE PRECISION',
      'ALTER TABLE studios ADD COLUMN IF NOT EXISTS geo_lng DOUBLE PRECISION',
      'ALTER TABLE slot_bookings ADD COLUMN IF NOT EXISTS lang TEXT',
      'ALTER TABLE slot_bookings ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ',
    ]) await query(sql);
  })();

  // The studio's first session length, the default for a new slot.
  async function defaultSlotMinutes(studioId) {
    const r = await query('SELECT session_minutes FROM studios WHERE id=$1', [studioId]);
    return r.rows[0]?.session_minutes?.[0] || 60;
  }

  async function recordBookingLang(slotId, userId, lang) {
    if (!lang) return;
    await query('UPDATE slot_bookings SET lang=$1 WHERE slot_id=$2 AND user_id=$3', [lang, slotId, userId]);
  }

  // Everything the appointment emails need, per booking of a slot (optionally only these members).
  async function slotEmailRows(slotId, userIds = null) {
    const r = await query(
      `SELECT s.id AS slot_id, s.datetime, s.duration_minutes, s.notes,
              st.id AS studio_id, st.email AS studio_email, st.name AS studio_name, st.name_he AS studio_name_he, st.gender_he,
              st.location, st.location_he, st.city, st.city_he, st.slug,
              u.id AS user_id, u.name AS user_name, u.email AS user_email, u.email_prefs,
              sb.lang, GREATEST(COALESCE(sb.credits_paid, s.credit_cost, 0), 0) AS credits
         FROM slot_bookings sb
         JOIN appointment_slots s ON s.id = sb.slot_id
         JOIN studios st ON st.id = s.studio_id
         JOIN users u ON u.id = sb.user_id
        WHERE sb.slot_id = $1 AND ($2::int[] IS NULL OR sb.user_id = ANY($2::int[]))
        ORDER BY sb.id`, [slotId, userIds]);
    return r.rows;
  }

  const wantsBookingEmails = (row) => row.email_prefs?.bookings !== false;

  // A new booking: a confirmation to the member (unless they turned booking emails off)
  // and an email to the studio, each with the appointment to add to a calendar.
  async function notifyBooking(slotId, userId) {
    const [row] = await slotEmailRows(slotId, [userId]);
    if (!row) return;
    if (wantsBookingEmails(row)) await sendEmail({ to: row.user_email, ...memberBookingEmail(row, esc, site) });
    await sendEmail({ to: row.studio_email, ...studioBookingEmail(row, esc) });
  }

  // Cancelled bookings (rows read before they were deleted). The member cancelled: the studio is
  // told and the member gets a copy (if they want booking emails). The studio cancelled (deleted
  // the slot): every member who had booked it is told.
  async function notifyCancellation(rows, by) {
    for (const row of rows) {
      if (by === 'member') {
        await sendEmail({ to: row.studio_email, ...cancellationEmail(row, 'studio', by, esc, site) });
        if (wantsBookingEmails(row)) await sendEmail({ to: row.user_email, ...cancellationEmail(row, 'member', by, esc, site) });
      } else {
        await sendEmail({ to: row.user_email, ...cancellationEmail(row, 'member', by, esc, site) });
      }
    }
  }

  // Hourly. Each booking is claimed (reminder_sent_at set) in the same statement that selects
  // it, so it is reminded at most once, also across restarts and with several instances.
  // Reminds bookings 1–25 h ahead that were made at least 12 h before the appointment.
  async function sendAppointmentReminders() {
    const r = await query(
      `UPDATE slot_bookings sb SET reminder_sent_at = now()
         FROM appointment_slots s, users u, studios st
        WHERE s.id = sb.slot_id AND u.id = sb.user_id AND st.id = s.studio_id
          AND sb.reminder_sent_at IS NULL
          AND s.datetime > now() + interval '1 hour' AND s.datetime <= now() + interval '25 hours'
          AND sb.created_at <= s.datetime - interval '12 hours'
          AND COALESCE((u.email_prefs->>'reminders')::boolean, true)
      RETURNING sb.id, sb.lang, s.datetime, s.duration_minutes, u.name AS user_name, u.email AS user_email,
                st.name AS studio_name, st.name_he AS studio_name_he, st.location, st.location_he,
                st.city, st.city_he, st.slug`
    );
    for (const row of r.rows) {
      const { subject, html } = reminderEmail(row, esc, site);
      await sendEmail({ to: row.user_email, subject, html });
    }
    return r.rows.length;
  }

  return { ready, defaultSlotMinutes, recordBookingLang, slotEmailRows, notifyBooking, notifyCancellation, sendAppointmentReminders };
}

module.exports = {
  registerStudioProfile, cleanProfileFields, cleanOpeningHours, calendarHours, normalisePhone, bookingLang,
  reminderEmail, studioBookingEmail, memberBookingEmail, cancellationEmail, PROFILE_PUBLIC_COLS, LANGUAGE_CODES, DAYS,
};
