// server.js (CommonJS)
// npm i express pg cors bcryptjs dotenv jsonwebtoken cookie-parser express-rate-limit resend

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const { rateLimit } = require('express-rate-limit');
const cron = require('node-cron');
const { Resend } = require('resend');
const Stripe = require('stripe');
const twilio = require('twilio');
const { Pool } = require('pg');
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const cloudinary = require('cloudinary').v2;
const helmet = require('helmet');
const { registerRunning } = require('./running');
const { registerStudioPublic, cleanPublicFields, SELECT_BY_ID: STUDIO_PUBLIC_BY_ID } = require('./studio-public');
const { registerStudioProfile, cleanProfileFields, bookingLang } = require('./studio-profile');
const { registerBlog } = require('./blog');
const { registerRace } = require('./race');
const { registerGarmin } = require('./garmin');
const { parseKinds } = require('./member-kinds');
const { BRAND, oneLine, calendarParts, outbox } = require('./email-kit');

// Escape user-controlled text before putting it into email HTML. Without this,
// a studio/user name or message could inject links/markup into emails that
// arrive from FitFlex's own domain (phishing).
// Emails and notifications show times as the studio and its clients see them. The server
// runs in UTC on Render, so without this every time came out 2–3 hours early.
const ISRAEL_TZ = 'Asia/Jerusalem';

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Blog content is rendered with dangerouslySetInnerHTML on the frontend — sanitize on write.
const app = express();

// Render (and most PaaS hosts) sit behind one reverse proxy. Without this,
// req.ip is the proxy's address, so every visitor shares one rate-limit bucket.
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1));

// Security headers. Uploaded images are loaded cross-origin by the frontend,
// so allow cross-origin resource loading.
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// ---- Config ----
const port = process.env.PORT || 3000;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Neon (and most hosted Postgres) require SSL; local dev does not.
  // Verify the server certificate (Neon uses a publicly trusted CA); without it
  // anyone on the network path could impersonate the DB. DB_SSL_NO_VERIFY=1 is
  // an emergency escape hatch only.
  ssl: process.env.DATABASE_URL?.includes('neon.tech')
    ? { rejectUnauthorized: process.env.DB_SSL_NO_VERIFY !== '1' } // nosemgrep: bypass-tls-verification
    : false,
});
const isProd = process.env.NODE_ENV === 'production';
// A real secret is mandatory everywhere except explicit local dev/test. Failing
// closed matters: the dev fallback below is public on GitHub, so if a deploy
// forgot NODE_ENV=production AND JWT_SECRET, anyone could forge login tokens.
const isLocalDev = ['development', 'test'].includes(process.env.NODE_ENV);
if (!isLocalDev && !process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET env var is required (only NODE_ENV=development/test may omit it)');
}
if (!isProd && !isLocalDev) {
  console.warn('[config] NODE_ENV is not set to production/development/test — cookies will not be cross-site capable. Set NODE_ENV=production on Render.');
}
const JWT_SECRET = process.env.JWT_SECRET || 'fitflex-dev-secret-change-in-prod';

// Resend email client (only active when RESEND_API_KEY is set)
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const FROM_EMAIL = process.env.RESEND_FROM_EMAIL || 'FitFlex <noreply@fitflex.app>';

// Stripe (only active when STRIPE_SECRET_KEY is set)
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;

// Twilio (only active when TWILIO_ACCOUNT_SID is set)
const twilioClient = (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN)
  ? twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN)
  : null;
const TWILIO_WHATSAPP_FROM = process.env.TWILIO_WHATSAPP_FROM || 'whatsapp:+14155238886'; // Twilio sandbox default

// Credit pack definitions (also used on /pricing page)
const CREDIT_PACKS = [
  { id: 'pack_10',  credits: 10,  price_cents: 1500, label: '10 Credits', popular: false },
  { id: 'pack_25',  credits: 25,  price_cents: 3000, label: '25 Credits', popular: true  },
  { id: 'pack_50',  credits: 50,  price_cents: 5000, label: '50 Credits', popular: false },
];

// ---- Middleware ----
// The Stripe webhook must receive the raw, unparsed body to verify its
// signature, so skip JSON parsing for that one route.
const jsonParser = express.json();
// Running routes/tracks carry long polylines; give them a bigger body limit.
const bigJsonParser = express.json({ limit: '1mb' });
const RAW_BODY_PATHS = new Set(['/api/payments/webhook', '/api/garmin/business/webhook']);
app.use((req, res, next) => {
  // Webhooks verify a signature over the raw body, so they skip the JSON parser.
  if (RAW_BODY_PATHS.has(req.path)) return next();
  return (req.path.startsWith('/api/running/') ? bigJsonParser : jsonParser)(req, res, next);
});
app.use(cookieParser());

// ---- File uploads ----
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir);
app.use('/uploads', express.static(uploadsDir));

if (process.env.CLOUDINARY_CLOUD_NAME) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
}

const upload = multer({
  dest: uploadsDir,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
  fileFilter(req, file, cb) {
    if (/^image\/(jpeg|png|webp|gif)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error('Only image files are allowed'));
  },
});

// CORS (credentialed). Only exact, trusted origins in production.
// The old /https:\/\/fitflex-frontend.*\.vercel\.app$/ pattern matched ANY Vercel
// project named fitflex-frontend-*, which anyone can create, and those pages could
// then make logged-in requests on a visitor's behalf.
// Extra origins (e.g. a specific Vercel preview URL): CORS_EXTRA_ORIGINS=a,b
const allowedOrigins = [
  'https://fitflex.nadavhardof.com',
  // www.nadavhardof.com / nadavhardof.com are the umbrella site, not FitFlex: not allowed.
  'https://your-portfolio-g56q.vercel.app', // old address; keep until it redirects
  ...(process.env.CORS_EXTRA_ORIGINS || '').split(',').map(o => o.trim()).filter(Boolean),
];
if (process.env.FRONTEND_URL) allowedOrigins.push(process.env.FRONTEND_URL.replace(/\/$/, ''));
if (!isProd) {
  // Local dev, incl. testing from a phone on the LAN.
  allowedOrigins.push(
    'http://localhost:5173',
    /^http:\/\/192\.168\.\d{1,3}\.\d{1,3}(:\d{1,5})?$/, // eslint-disable-line security/detect-unsafe-regex -- anchored, bounded, dev-only
    /^http:\/\/10\.\d{1,3}\.\d{1,3}\.\d{1,3}(:\d{1,5})?$/, // eslint-disable-line security/detect-unsafe-regex -- anchored, bounded, dev-only
  );
}

app.use(cors({ origin: allowedOrigins, credentials: true }));

// ---- Rate limiting ----
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,
  message: { error: 'Too many login attempts. Please try again in 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const resetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5,
  message: { error: 'Too many password reset requests. Please try again in 1 hour.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Cap account creation per IP (anti-spam)
const signupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  message: { error: 'Too many accounts created from this network. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// General write limiter for booking / payment / messaging spam
const writeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 60,
  message: { error: 'Too many requests. Please slow down and try again shortly.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// ---- DB helper ----
async function query(sql, params) {
  const client = await pool.connect();
  try {
    return await client.query(sql, params);
  } finally {
    client.release();
  }
}

// Run `fn(client)` inside a real transaction on ONE pooled connection.
// (Calling query('BEGIN') etc. does not work: each query() call may use a
// different connection, so the statements are never actually grouped.)
async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Throw inside a route/transaction to return a specific status + message.
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---- Schema migrations needed by the credit-safety fixes ----
// Record what was actually paid, so a later price change can't inflate refunds.
const schemaReady = Promise.all([
  query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS credits_paid INT')
    .catch(e => console.error('[migrate] bookings.credits_paid error:', e.message)),
  query('ALTER TABLE slot_bookings ADD COLUMN IF NOT EXISTS credits_paid INT')
    .catch(e => console.error('[migrate] slot_bookings.credits_paid error:', e.message)),
  // Studio password resets: password_resets.user_id has an FK to users, so the
  // old "negative id = studio" trick always failed. Give studios their own column.
  query('ALTER TABLE password_resets ADD COLUMN IF NOT EXISTS studio_id INT REFERENCES studios(id) ON DELETE CASCADE')
    .catch(e => console.error('[migrate] password_resets.studio_id error:', e.message)),
  // Stripe retries webhooks — one purchase row (and one credit grant) per session.
  query('CREATE UNIQUE INDEX IF NOT EXISTS uq_credit_purchases_session ON credit_purchases(stripe_session_id)')
    .catch(e => console.error('[migrate] credit_purchases unique index error:', e.message)),
  // Reminders are sent once: a class booking is marked when reminded, and each member's
  // group-event reminder is recorded (the hourly job used to send them twice).
  // "What kind of mover are you?": the member's chosen kinds (member-kinds.js). Private.
  // Here rather than fire-and-forget, because signup writes it.
  query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS kinds TEXT[] NOT NULL DEFAULT '{}'`)
    .catch(e => console.error('[migrate] users.kinds error:', e.message)),
  query('ALTER TABLE bookings ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ')
    .catch(e => console.error('[migrate] bookings.reminder_sent_at error:', e.message)),
  query(`CREATE TABLE IF NOT EXISTS event_reminders_sent (
           event_id INT NOT NULL REFERENCES group_events(id) ON DELETE CASCADE,
           user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
           sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
           PRIMARY KEY (event_id, user_id))`)
    .catch(e => console.error('[migrate] event_reminders_sent error:', e.message)),
]);

// ---- Email notification prefs column ----
query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_prefs JSONB NOT NULL DEFAULT '{"bookings":true,"reminders":true,"messages":true}'::jsonb`)
  .catch(e => console.error('[migrate] email_prefs error:', e.message));

// ---- Nutrition tracking init ----
// Per-user daily food/macro log. `mode` records whether the entry was a rough
// estimate (preset food × servings) or an exact manual entry.
query(`
  CREATE TABLE IF NOT EXISTS nutrition_entries (
    id          SERIAL PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    entry_date  DATE NOT NULL DEFAULT CURRENT_DATE,
    name        TEXT NOT NULL,
    protein     NUMERIC(7,1) NOT NULL DEFAULT 0,
    carbs       NUMERIC(7,1) NOT NULL DEFAULT 0,
    fat         NUMERIC(7,1) NOT NULL DEFAULT 0,
    calories    NUMERIC(7,1) NOT NULL DEFAULT 0,
    mode        TEXT NOT NULL DEFAULT 'exact' CHECK (mode IN ('exact','estimate')),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )
`)
  // Index must wait for the table — these run un-awaited at startup, so chain it.
  .then(() => query(`CREATE INDEX IF NOT EXISTS idx_nutrition_user_date ON nutrition_entries(user_id, entry_date)`))
  .catch(e => console.error('[nutrition] table init error:', e.message));
// Per-user daily targets (survives across devices alongside the log).
query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS nutrition_goal JSONB NOT NULL DEFAULT '{"protein":150,"carbs":200,"fat":65,"calories":2000,"water":2000}'::jsonb`)
  .catch(e => console.error('[migrate] nutrition_goal error:', e.message));
// One water total (ml) per user per day.
query(`
  CREATE TABLE IF NOT EXISTS nutrition_water (
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    entry_date  DATE NOT NULL DEFAULT CURRENT_DATE,
    ml          INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, entry_date)
  )
`).catch(e => console.error('[nutrition] water table init error:', e.message));
// Optional, private body + training profile used to auto-compute macro targets.
query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS nutrition_profile JSONB`)
  .catch(e => console.error('[migrate] nutrition_profile error:', e.message));

// ---- JWT / Cookie helpers ----
function signToken(payload) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });
}

function setAuthCookie(res, token) {
  res.cookie('fitflex_token', token, {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
  });
}

// optionalAuth — reads JWT if present, returns null if missing/invalid (no blocking)
function optionalAuth(req) {
  let token = req.cookies?.fitflex_token;
  if (!token) {
    const auth = req.headers.authorization;
    if (auth && auth.startsWith('Bearer ')) token = auth.slice(7);
  }
  if (!token) return null;
  try { return jwt.verify(token, JWT_SECRET); } catch { return null; }
}

// requireAuth middleware — verifies a JWT from the Authorization header OR the cookie.
// The Bearer token is tried first: it is what the app sends from the current session,
// while the cross-site cookie can be an old one the browser kept from an earlier login
// (a stale cookie used to win and lock members out until they logged out and back in).
function requireAuth(req, res, next) {
  const auth = req.headers.authorization;
  const candidates = [
    auth && auth.startsWith('Bearer ') ? auth.slice(7) : null,
    req.cookies?.fitflex_token,
  ].filter(Boolean);
  // `code` tells the app this is about the login itself (not, say, a wrong current password),
  // so it can clear a stale session and send the member to log in again.
  if (!candidates.length) return res.status(401).json({ error: 'Not authenticated', code: 'not_authenticated' });
  for (const token of candidates) {
    try {
      req.user = jwt.verify(token, JWT_SECRET);
      return next();
    } catch { /* try the next one */ }
  }
  return res.status(401).json({ error: 'Session expired — please log in again', code: 'session_expired' });
}

// ---- Ownership helpers (authorization) ----
// requireAuth only proves a caller is logged in; these prove they own the resource.
function ownsUser(req, id) {
  return req.user?.role === 'user' && req.user.id === Number(id);
}
function ownsStudio(req, id) {
  return req.user?.role === 'studio' && req.user.id === Number(id);
}
const FORBIDDEN = { error: 'Forbidden' };

// requireUser — like requireAuth, but only member (role 'user') accounts pass.
// User and studio ids come from separate tables and overlap, so any route that
// treats req.user.id as a users.id MUST use this, or studio #5 acts as user #5.
function requireUser(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== 'user') {
      return res.status(403).json({ error: 'This action is only available to member accounts' });
    }
    next();
  });
}

// Credit cost must be a whole, non-negative, bounded number of credits.
// Negative costs would turn booking into a credit generator.
const MAX_CREDIT_COST = 100;
function parseCreditCost(v, fallback = 1) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= MAX_CREDIT_COST ? n : null;
}
function parseCapacity(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= 10000 ? n : undefined;
}

// ---- Input validation helpers ----
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function isValidEmail(email) { return typeof email === 'string' && EMAIL_RE.test(email.trim()); }
function isValidPassword(pw) { return typeof pw === 'string' && pw.length >= 8; }

// ---- Email helpers ----

// Send an email via Resend (gracefully no-ops if not configured)
// ics: { content, filename } — a calendar file to attach.
async function sendEmail({ to, subject, html, ics }) {
  if (!to) return;
  if (!resend) {
    console.log(`[email] Not configured — would have sent to ${to}: ${subject}`);
    if (process.env.NODE_ENV === 'test') outbox.push({ to, subject, html, ics });
    return;
  }
  try {
    const payload = { from: FROM_EMAIL, to: Array.isArray(to) ? to : [to], subject, html };
    if (ics) {
      payload.attachments = [{
        filename: ics.filename,
        content: Buffer.from(ics.content).toString('base64'),
        contentType: 'text/calendar; charset=utf-8; method=PUBLISH',
      }];
    }
    await resend.emails.send(payload);
  } catch (err) {
    console.error('[email] Send failed:', err.message);
  }
}

// Booking confirmation email (sent to user + studio), each with the class to add to a calendar.
async function sendBookingConfirmation({ userEmail, userName, studioEmail, studioName, className, datetime, location, creditCost, classId, emailUser = true }) {
  const classDate = new Date(datetime);
  const classEnd = new Date(classDate.getTime() + 60 * 60 * 1000); // classes have no length yet: 1 h
  const friendlyDate = classDate.toLocaleDateString('en-US', { timeZone: ISRAEL_TZ, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  const friendlyTime = classDate.toLocaleTimeString('en-US', { timeZone: ISRAEL_TZ, hour: '2-digit', minute: '2-digit' });
  const credits = Number(creditCost) > 0 ? `<p style="color:#555">Credits used: <strong>${esc(creditCost)}</strong></p>` : '';

  // The member's event. The studio's has the class's own uid, so every booking's file updates
  // one calendar event instead of adding one per attendee.
  const user = calendarParts({
    uid: `class-${classId}-user`, summary: `${className} @ ${studioName}`, start: classDate, end: classEnd,
    location: location || studioName, description: 'Booked on FitFlex.',
  }, { esc });
  const studio = calendarParts({
    uid: `class-${classId}`, summary: className, start: classDate, end: classEnd,
    location: location || studioName, description: 'Your class on FitFlex.',
  }, { esc });

  const userHtml = `
    <div style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">
      <h2 style="color:${BRAND.accent}">Booking confirmed 🎉</h2>
      <p>Hi ${esc(userName)}, you're all set for:</p>
      <div style="background:${BRAND.soft};border-radius:12px;padding:16px;margin:16px 0">
        <p style="margin:0 0 6px"><strong>${esc(className)}</strong></p>
        <p style="margin:0 0 4px;color:#555">📍 ${esc(studioName)}${location ? ' · ' + esc(location) : ''}</p>
        <p style="margin:0 0 4px;color:#555">📅 ${friendlyDate}</p>
        <p style="margin:0;color:#555">🕐 ${friendlyTime}</p>
      </div>
      ${credits}${user.button}
      <hr style="border:none;border-top:1px solid #eee;margin:24px 0">
      <p style="color:#aaa;font-size:12px">FitFlex — your fitness marketplace</p>
    </div>`;

  const studioHtml = `
    <div style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">
      <h2 style="color:${BRAND.accent}">New booking 📋</h2>
      <p><strong>${esc(userName)}</strong> has booked a spot in:</p>
      <div style="background:${BRAND.soft};border-radius:12px;padding:16px;margin:16px 0">
        <p style="margin:0 0 6px"><strong>${esc(className)}</strong></p>
        <p style="margin:0 0 4px;color:#555">📅 ${friendlyDate}</p>
        <p style="margin:0;color:#555">🕐 ${friendlyTime}</p>
      </div>
      ${studio.button}
      <hr style="border:none;border-top:1px solid #eee;margin:24px 0">
      <p style="color:#aaa;font-size:12px">FitFlex — your fitness marketplace</p>
    </div>`;

  await Promise.all([
    emailUser
      ? sendEmail({ to: userEmail, subject: oneLine(`Booking confirmed: ${className}`), html: userHtml, ics: user.ics })
      : null,
    sendEmail({ to: studioEmail, subject: oneLine(`New booking: ${className} — ${userName}`), html: studioHtml, ics: studio.ics }),
  ]);
}

// Cancellation email (sent to user + studio)
async function sendCancellationNotice({ userEmail, userName, studioEmail, studioName, className, datetime, creditCost, emailUser = true }) {
  const classDate = new Date(datetime);
  const friendlyDate = classDate.toLocaleDateString('en-US', { timeZone: ISRAEL_TZ, weekday: 'long', month: 'long', day: 'numeric' });
  const friendlyTime = classDate.toLocaleTimeString('en-US', { timeZone: ISRAEL_TZ, hour: '2-digit', minute: '2-digit' });
  const n = Number(creditCost) || 0;
  const refund = n > 0 ? `<p style="color:#555"><strong>${n} credit${n !== 1 ? 's' : ''}</strong> ${n !== 1 ? 'have' : 'has'} been refunded to your account.</p>` : '';

  const userHtml = `
    <div style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">
      <h2 style="color:${BRAND.danger}">Booking cancelled</h2>
      <p>Hi ${esc(userName)}, your booking has been cancelled:</p>
      <div style="background:${BRAND.dangerSoft};border-radius:12px;padding:16px;margin:16px 0">
        <p style="margin:0 0 6px"><strong>${esc(className)}</strong> @ ${esc(studioName)}</p>
        <p style="margin:0 0 4px;color:#555">📅 ${friendlyDate} · ${friendlyTime}</p>
      </div>
      ${refund}
      <p style="color:#888;font-size:13px">If you added it to your calendar, you can delete it there.</p>
      <hr style="border:none;border-top:1px solid #eee;margin:24px 0">
      <p style="color:#aaa;font-size:12px">FitFlex — your fitness marketplace</p>
    </div>`;

  const studioHtml = `
    <div style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">
      <h2 style="color:${BRAND.danger}">Booking cancelled</h2>
      <p><strong>${esc(userName)}</strong> has cancelled their booking for:</p>
      <div style="background:${BRAND.dangerSoft};border-radius:12px;padding:16px;margin:16px 0">
        <p style="margin:0 0 6px"><strong>${esc(className)}</strong></p>
        <p style="margin:0;color:#555">📅 ${friendlyDate} · ${friendlyTime}</p>
      </div>
      <hr style="border:none;border-top:1px solid #eee;margin:24px 0">
      <p style="color:#aaa;font-size:12px">FitFlex — your fitness marketplace</p>
    </div>`;

  await Promise.all([
    emailUser
      ? sendEmail({ to: userEmail, subject: oneLine(`Booking cancelled: ${className}`), html: userHtml })
      : null,
    sendEmail({ to: studioEmail, subject: oneLine(`Cancellation: ${className} — ${userName}`), html: studioHtml }),
  ]);
}

// ---- Constants ----
const SPORT_TYPES = [
  'Yoga', 'Pilates', 'HIIT', 'Cycling', 'Boxing',
  'Swimming', 'CrossFit', 'Dance', 'Martial Arts',
  'Shiatsu', 'Running', 'Other'
];

// =====================
// PUBLIC ROUTES
// =====================

app.get('/api/ping', (req, res) => res.json({ ok: true, message: 'pong from backend' }));

app.get('/api/sport-types', (req, res) => res.json({ sport_types: SPORT_TYPES }));

// GET /api/classes
app.get('/api/classes', async (req, res) => {
  try {
    const r = await query(
      `SELECT c.id, c.name, c.datetime, c.sport_type, c.credit_cost, c.capacity,
              s.id AS studio_id, s.name AS studio_name, s.location AS studio_location
         FROM classes c
         JOIN studios s ON s.id = c.studio_id
       ORDER BY c.datetime ASC`
    );
    res.json({ classes: r.rows });
  } catch (err) {
    console.error('classes error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Name-based studio pages, Hebrew fields, services (studio-public.js).
const studioPublic = registerStudioPublic(app, { query });
// Hours, sessions, languages, access, contact buttons, appointment emails (studio-profile.js).
const studioProfile = registerStudioProfile({
  query, sendEmail, esc, siteUrl: process.env.FRONTEND_URL || 'https://fitflex.nadavhardof.com',
});
const studioReady = Promise.all([
  studioPublic.ready.catch(e => console.error('[migrate] studio pages error:', e.message)),
  studioProfile.ready.catch(e => console.error('[migrate] studio profile error:', e.message)),
]);
// The studio's own view of its contact settings (the public page only gets what is switched on).
async function withContactSettings(studio, req) {
  const viewer = optionalAuth(req);
  if (!studio || viewer?.role !== 'studio' || viewer.id !== studio.id) return studio;
  const r = await query('SELECT contact FROM studios WHERE id=$1', [studio.id]);
  return { ...studio, contact_settings: r.rows[0]?.contact || null };
}

// GET /api/health — for an uptime monitor. Never touches the database, so pinging it
// every few minutes keeps the server awake without keeping the database awake.
app.get('/api/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true });
});

// GET /api/studios  — public list of all studios
app.get('/api/studios', async (req, res) => {
  try {
    const r = await query(
      `SELECT id, slug, name, name_he, city, city_he, neighbourhood, location, location_he, about, about_he, services,
              verified, gender_he, offers_appointments, opening_hour, closing_hour
         FROM studios
        ORDER BY verified DESC, name ASC`
    );
    res.json({ studios: r.rows });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/studios/:studioId  — public studio profile
app.get('/api/studios/:studioId', async (req, res) => {
  const studioId = Number(req.params.studioId);
  if (!Number.isInteger(studioId)) return res.status(400).json({ error: 'Invalid studio id' });
  try {
    const r = await query(
      STUDIO_PUBLIC_BY_ID,
      [studioId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Studio not found' });
    res.json({ studio: await withContactSettings(r.rows[0], req) });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/studios/:studioId/classes
app.get('/api/studios/:studioId/classes', async (req, res) => {
  const studioId = Number(req.params.studioId);
  if (!Number.isInteger(studioId)) return res.status(400).json({ error: 'Invalid studio id' });
  try {
    // booked_count lets the calendar show a full class; my_booking_id (only for the signed-in
    // member, from the session) lets them cancel their own booking from the calendar.
    const viewer = optionalAuth(req);
    const me = viewer?.role === 'user' ? viewer.id : null;
    const r = await query(
      'SELECT c.id, c.name, c.datetime, c.sport_type, c.credit_cost, c.capacity, ' +
      '       (SELECT COUNT(*)::int FROM bookings b WHERE b.class_id = c.id) AS booked_count, ' +
      '       (SELECT b.id FROM bookings b WHERE b.class_id = c.id AND b.user_id = $2) AS my_booking_id ' +
      '  FROM classes c ' +
      ' WHERE c.studio_id = $1 ' +
      ' ORDER BY c.datetime DESC',
      [studioId, me]
    );
    res.json({ classes: r.rows });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/users/:userId/profile  — public profile
app.get('/api/users/:userId/profile', async (req, res) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId)) return res.status(400).json({ error: 'Invalid user id' });
  try {
    const r = await query('SELECT id, name, bio, public_fields, credits FROM users WHERE id=$1', [userId]);
    if (!r.rows.length) return res.status(404).json({ error: 'User not found' });
    const user = r.rows[0];
    const publicFields = (user.public_fields || 'name').split(',');
    const profile = { id: user.id };
    if (publicFields.includes('name')) profile.name = user.name;
    if (publicFields.includes('bio')) profile.bio = user.bio;
    if (publicFields.includes('credits')) profile.credits = user.credits;
    res.json({ profile });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// SIGNUP / LOGIN / LOGOUT
// =====================

// POST /api/signup/user
app.post('/api/signup/user', signupLimiter, async (req, res) => {
  const { name, email, password } = req.body || {};
  if (!name || !email || !password) return res.status(400).json({ error: 'name, email, and password are required' });
  if (!isValidEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address' });
  if (!isValidPassword(password)) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  // Optional "What kind of mover are you?" answer; checked strictly (member-kinds.js).
  let kinds = [];
  if (req.body.kinds !== undefined) {
    const parsed = parseKinds(req.body.kinds);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    kinds = parsed.kinds;
  }
  try {
    const exists = await query('SELECT 1 FROM users WHERE name=$1 OR email=$2', [name, email]);
    if (exists.rows.length) return res.status(409).json({ error: 'Name or email already exists' });
    const hashed = await bcrypt.hash(password, 10);
    const inserted = await query(
      'INSERT INTO users (name, email, password, kinds) VALUES ($1,$2,$3,$4) RETURNING id',
      [name, email, hashed, kinds]
    );
    const id = inserted.rows[0].id;
    const token = signToken({ id, role: 'user', email });
    setAuthCookie(res, token);
    res.status(201).json({ user: { id, name, email, role: 'user', kinds }, token, message: 'User registered successfully' });
  } catch (err) {
    console.error('signup/user error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/signup/studio
app.post('/api/signup/studio', signupLimiter, async (req, res) => {
  const { name, email, password, location } = req.body || {};
  if (!name || !email || !password) return res.status(400).json({ error: 'name, email, and password are required' });
  // Kinds of mover belong to members; a studio's kinds come from the services it lists.
  if (req.body.kinds !== undefined) return res.status(400).json({ error: 'kinds are only for member accounts' });
  if (!isValidEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address' });
  if (!isValidPassword(password)) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  try {
    const exists = await query('SELECT 1 FROM studios WHERE name=$1 OR email=$2', [name, email]);
    if (exists.rows.length) return res.status(409).json({ error: 'Studio name or email already exists' });
    const hashed = await bcrypt.hash(password, 10);
    const inserted = await query(
      'INSERT INTO studios (name, email, password, location) VALUES ($1,$2,$3,$4) RETURNING id',
      [name, email, hashed, location || null]
    );
    const id = inserted.rows[0].id;
    await studioPublic.assignSlug(id).catch(e => console.error('[studio] slug error:', e.message));
    const token = signToken({ id, role: 'studio', email });
    setAuthCookie(res, token);
    res.status(201).json({ user: { id, name, email, role: 'studio' }, token, message: 'Studio registered successfully' });
  } catch (err) {
    console.error('signup/studio error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/login
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser-not-a-real-password', 10);
app.post('/api/login', loginLimiter, async (req, res) => {
  try {
    let { email } = req.body || {};
    const { password } = req.body || {};
    if (typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'email and password are required' });
    }
    email = email.trim().toLowerCase();
    // Don't trim the password: signup/reset store it untrimmed, so trimming
    // here locked out anyone whose password starts/ends with a space.

    // Try users
    let r = await query('SELECT id, name, email, password, kinds FROM users WHERE lower(email)=$1', [email]);
    if (r.rows.length) {
      const u = r.rows[0];
      const ok = await bcrypt.compare(password, u.password);
      if (!ok) return res.status(401).json({ error: 'Invalid credentials' });
      const token = signToken({ id: u.id, role: 'user', email: u.email });
      setAuthCookie(res, token);
      return res.json({ user: { id: u.id, name: u.name, email: u.email, role: 'user', kinds: u.kinds || [] }, token });
    }

    // Try studios
    r = await query('SELECT id, name, email, password FROM studios WHERE lower(email)=$1', [email]);
    if (r.rows.length) {
      const s = r.rows[0];
      const ok = await bcrypt.compare(password, s.password);
      if (!ok) return res.status(401).json({ error: 'Invalid credentials' });
      const token = signToken({ id: s.id, role: 'studio', email: s.email });
      setAuthCookie(res, token);
      return res.json({ user: { id: s.id, name: s.name, email: s.email, role: 'studio' }, token });
    }

    // Same response + similar timing as a wrong password, so the login form
    // can't be used to discover which emails have accounts.
    await bcrypt.compare(password, DUMMY_HASH);
    return res.status(401).json({ error: 'Invalid credentials' });
  } catch (err) {
    console.error('[login] error', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/logout
app.post('/api/logout', (req, res) => {
  res.clearCookie('fitflex_token', {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
  });
  res.json({ ok: true });
});

// =====================
// USER PROTECTED ROUTES
// =====================

// GET /api/users/:userId/bookings
app.get('/api/users/:userId/bookings', requireAuth, async (req, res) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId)) return res.status(400).json({ error: 'Invalid user id' });
  if (!ownsUser(req, userId)) return res.status(403).json(FORBIDDEN);
  try {
    const r = await query(
      `SELECT b.id, b.timestamp, b.payment_status,
              c.id AS class_id, c.name AS class_name, c.datetime, c.sport_type, c.credit_cost,
              s.name AS studio_name, s.location AS studio_location
         FROM bookings b
         JOIN classes c ON c.id = b.class_id
         JOIN studios s ON s.id = c.studio_id
        WHERE b.user_id=$1
        ORDER BY c.datetime DESC`,
      [userId]
    );
    res.json({ bookings: r.rows });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/users/:userId/settings
app.get('/api/users/:userId/settings', requireAuth, async (req, res) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId)) return res.status(400).json({ error: 'Invalid user id' });
  if (!ownsUser(req, userId)) return res.status(403).json(FORBIDDEN);
  try {
    const r = await query('SELECT id, name, email, bio, public_fields, credits, phone, email_prefs, kinds FROM users WHERE id=$1', [userId]);
    if (!r.rows.length) return res.status(404).json({ error: 'User not found' });
    res.json({ user: r.rows[0] });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/users/:userId/settings
app.patch('/api/users/:userId/settings', requireAuth, async (req, res) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId)) return res.status(400).json({ error: 'Invalid user id' });
  if (!ownsUser(req, userId)) return res.status(403).json(FORBIDDEN);
  const allowed = ['name', 'bio', 'public_fields', 'phone', 'email_prefs'];
  const fields = [], values = [];
  let idx = 1;
  for (const [k, v] of Object.entries(req.body || {})) {
    if (allowed.includes(k)) {
      fields.push(`${k}=$${idx++}`);
      values.push(k === 'email_prefs' ? JSON.stringify(v) : v);
    }
  }
  if (!fields.length) return res.status(400).json({ error: 'No valid fields to update' });
  try {
    const r = await query(
      `UPDATE users SET ${fields.join(',')} WHERE id=$${idx} RETURNING id,name,email,bio,public_fields,credits,phone,email_prefs`,
      [...values, userId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'User not found' });
    res.json({ user: r.rows[0] });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/users/:userId/kinds  {kinds: ['yoga', 'run']}  → {kinds}
// The member changes or clears ([]) their kinds of mover. Only their own (ownsUser).
app.patch('/api/users/:userId/kinds', requireAuth, async (req, res) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId)) return res.status(400).json({ error: 'Invalid user id' });
  if (!ownsUser(req, userId)) return res.status(403).json(FORBIDDEN);
  const parsed = parseKinds(req.body?.kinds);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  try {
    const r = await query('UPDATE users SET kinds=$1 WHERE id=$2 RETURNING kinds', [parsed.kinds, userId]);
    if (!r.rows.length) return res.status(404).json({ error: 'User not found' });
    res.json({ kinds: r.rows[0].kinds });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/users/:userId/password
app.patch('/api/users/:userId/password', requireAuth, async (req, res) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId)) return res.status(400).json({ error: 'Invalid user id' });
  if (!ownsUser(req, userId)) return res.status(403).json(FORBIDDEN);
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) return res.status(400).json({ error: 'currentPassword and newPassword required' });
  if (newPassword.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });
  try {
    const r = await query('SELECT password FROM users WHERE id=$1', [userId]);
    if (!r.rows.length) return res.status(404).json({ error: 'User not found' });
    const ok = await bcrypt.compare(currentPassword, r.rows[0].password);
    if (!ok) return res.status(401).json({ error: 'Current password is incorrect' });
    const hashed = await bcrypt.hash(newPassword, 10);
    await query('UPDATE users SET password=$1 WHERE id=$2', [hashed, userId]);
    res.json({ message: 'Password updated successfully' });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/book
app.post('/api/book', requireUser, writeLimiter, async (req, res) => {
  const classId = Number(req.body?.class_id);
  const userId = req.user.id; // never trust a user_id from the body
  if (!Number.isInteger(classId)) return res.status(400).json({ error: 'class_id is required' });
  try {
    const { cls, user } = await withTransaction(async (client) => {
      // Lock the class row: concurrent bookings for the same class queue up here,
      // so the capacity count below can't be raced.
      const clsRes = await client.query(
        `SELECT c.id, c.name, c.datetime, c.credit_cost, c.capacity,
                s.id AS studio_id, s.name AS studio_name, s.email AS studio_email, s.location, s.city
           FROM classes c JOIN studios s ON s.id = c.studio_id WHERE c.id=$1
            FOR UPDATE OF c`,
        [classId]
      );
      if (!clsRes.rows.length) throw new HttpError(404, 'Class not found');
      const cls = clsRes.rows[0];
      const cost = Math.max(0, cls.credit_cost ?? 0);

      // Lock the user row: concurrent bookings by the same user can't double-spend.
      const userRes = await client.query(
        'SELECT id, name, email, credits, email_prefs FROM users WHERE id=$1 FOR UPDATE',
        [userId]
      );
      if (!userRes.rows.length) throw new HttpError(404, 'User not found');
      const user = userRes.rows[0];

      const already = await client.query('SELECT 1 FROM bookings WHERE user_id=$1 AND class_id=$2', [userId, classId]);
      if (already.rows.length) throw new HttpError(409, 'You have already booked this class');

      if (cls.capacity) {
        const booked = await client.query('SELECT COUNT(*)::int AS c FROM bookings WHERE class_id=$1', [classId]);
        if (booked.rows[0].c >= cls.capacity) throw new HttpError(400, 'This class is fully booked');
      }

      if (user.credits < cost) {
        throw new HttpError(400, `Not enough credits. You have ${user.credits}, class costs ${cost}.`);
      }

      const bookingRes = await client.query(
        'INSERT INTO bookings (user_id, class_id, payment_status, credits_paid) VALUES ($1,$2,$3,$4) RETURNING id',
        [userId, classId, 'paid', cost]
      );
      await client.query('UPDATE users SET credits=credits-$1 WHERE id=$2', [cost, userId]);
      return { cls, user, bookingId: bookingRes.rows[0].id };
    });

    // Notify studio of new booking (non-blocking)
    createNotification({
      recipientType: 'studio',
      recipientId: cls.studio_id,
      type: 'booking',
      title: `New booking: ${cls.name}`,
      body: `${user.name} booked a spot in ${cls.name} on ${new Date(cls.datetime).toLocaleDateString('en-US', { timeZone: ISRAEL_TZ, weekday: 'short', month: 'short', day: 'numeric' })}.`,
    });

    // Send confirmation emails (non-blocking)
    sendBookingConfirmation({
      userEmail: user.email,
      userName: user.name,
      studioEmail: cls.studio_email,
      studioName: cls.studio_name,
      className: cls.name,
      datetime: cls.datetime,
      location: [cls.location, cls.city].filter(Boolean).join(', '),
      creditCost: cls.credit_cost,
      classId: cls.id,
      emailUser: user.email_prefs?.bookings !== false,
    }).catch(err => console.error('[email] booking confirmation failed:', err));

    res.status(201).json({ message: 'Booked successfully' });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    console.error('book error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/bookings/:id  — cancel + refund
app.delete('/api/bookings/:id', requireUser, async (req, res) => {
  const bookingId = Number(req.params.id);
  if (!Number.isInteger(bookingId)) return res.status(400).json({ error: 'Invalid booking id' });
  try {
    const r = await query(
      `SELECT b.id, b.user_id, c.datetime, COALESCE(b.credits_paid, c.credit_cost) AS credit_cost, c.name AS class_name,
              u.name AS user_name, u.email AS user_email, u.email_prefs AS user_email_prefs,
              s.id AS studio_id, s.name AS studio_name, s.email AS studio_email
         FROM bookings b
         JOIN classes c ON c.id = b.class_id
         JOIN users u ON u.id = b.user_id
         JOIN studios s ON s.id = c.studio_id
        WHERE b.id=$1`,
      [bookingId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Booking not found' });
    const booking = r.rows[0];
    if (booking.user_id !== req.user.id) return res.status(403).json(FORBIDDEN);
    if (new Date(booking.datetime) <= new Date()) {
      return res.status(400).json({ error: 'Cannot cancel a class that has already started or passed' });
    }
    await withTransaction(async (client) => {
      // The DELETE is the source of truth: if a concurrent request already
      // cancelled this booking, no row comes back and no refund is issued.
      const del = await client.query(
        'DELETE FROM bookings WHERE id=$1 AND user_id=$2 RETURNING id',
        [bookingId, req.user.id]
      );
      if (!del.rows.length) throw new HttpError(404, 'Booking not found');
      const refund = Math.max(0, booking.credit_cost ?? 0);
      await client.query('UPDATE users SET credits=credits+$1 WHERE id=$2', [refund, req.user.id]);
    });

    // Notify studio of cancellation (non-blocking)
    createNotification({
      recipientType: 'studio',
      recipientId: booking.studio_id,
      type: 'cancellation',
      title: `Cancellation: ${booking.class_name}`,
      body: `${booking.user_name} cancelled their booking for ${booking.class_name}.`,
    });

    // Send cancellation emails (non-blocking)
    sendCancellationNotice({
      userEmail: booking.user_email,
      userName: booking.user_name,
      studioEmail: booking.studio_email,
      studioName: booking.studio_name,
      className: booking.class_name,
      datetime: booking.datetime,
      creditCost: booking.credit_cost,
      emailUser: booking.user_email_prefs?.bookings !== false,
    }).catch(err => console.error('[email] cancellation notice failed:', err));

    res.json({ ok: true, message: 'Booking cancelled and credits refunded' });
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error('cancel booking error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// STUDIO PROTECTED ROUTES
// =====================

// PATCH /api/studios/:studioId
app.patch('/api/studios/:studioId', requireAuth, async (req, res) => {
  const studioId = Number(req.params.studioId);
  if (!Number.isInteger(studioId)) return res.status(400).json({ error: 'Invalid studio id' });
  if (!ownsStudio(req, studioId)) return res.status(403).json(FORBIDDEN);
  const allowed = ['about', 'phone', 'website', 'instagram', 'city', 'neighbourhood', 'location', 'accepts_enquiries', 'offers_appointments', 'opening_hour', 'closing_hour', 'tagline', 'cover_color', 'cover_photo'];
  const fields = [], values = [];
  let idx = 1;
  for (const [k, v] of Object.entries(req.body || {})) {
    if (allowed.includes(k)) { fields.push(`${k}=$${idx++}`); values.push(v); }
  }
  // Hebrew text, services and the page address (validated in studio-public.js).
  const pub = cleanPublicFields(req.body || {});
  if (pub.error) return res.status(400).json({ error: pub.error });
  const { slug, ...pubFields } = pub.fields;
  for (const [k, v] of Object.entries(pubFields)) { fields.push(`${k}=$${idx++}`); values.push(v); }
  // Hours, sessions, languages, access, contact (validated in studio-profile.js). Weekly hours
  // also set opening_hour/closing_hour for the appointment calendar, overriding any sent here.
  const prof = cleanProfileFields(req.body || {});
  if (prof.error) return res.status(400).json({ error: prof.error });
  for (const [k, v] of Object.entries(prof.fields)) {
    const at = fields.findIndex(f => f.startsWith(`${k}=`));
    if (at >= 0) { values[at] = v; continue; }
    fields.push(`${k}=$${idx++}`); values.push(v);
  }
  if (!fields.length && !slug) return res.status(400).json({ error: 'No valid fields to update' });
  try {
    if (slug) {
      const moved = await studioPublic.changeSlug(studioId, slug);
      if (moved.conflict) return res.status(409).json({ error: 'That page address is taken' });
    }
    fields.push('updated_at=now()');
    const r = await query(
      `UPDATE studios SET ${fields.join(',')} WHERE id=$${idx} RETURNING id`,
      [...values, studioId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Studio not found' });
    res.json({ studio: await withContactSettings((await query(STUDIO_PUBLIC_BY_ID, [studioId])).rows[0], req) });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/studios/:studioId/cover-photo — upload cover image
app.post('/api/studios/:studioId/cover-photo', requireAuth, upload.single('photo'), async (req, res) => {
  const studioId = parseInt(req.params.studioId);
  if (req.user.id !== studioId || req.user.role !== 'studio') return res.status(403).json({ error: 'Forbidden' });
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  let photoUrl;
  if (process.env.CLOUDINARY_CLOUD_NAME) {
    // Production: upload to Cloudinary, then delete temp file
    const result = await cloudinary.uploader.upload(req.file.path, {
      folder: 'fitflex/studios',
      public_id: `studio-${studioId}`,
      overwrite: true,
      transformation: [{ width: 1200, height: 400, crop: 'fill', quality: 'auto' }],
    });
    fs.unlinkSync(req.file.path); // eslint-disable-line security/detect-non-literal-fs-filename -- multer temp path
    photoUrl = result.secure_url;
  } else {
    // Local dev: serve from /uploads
    const ext = req.file.mimetype.split('/')[1].replace('jpeg', 'jpg');
    const newName = `studio-${studioId}-${Date.now()}.${ext}`;
    const newPath = path.join(uploadsDir, newName); // nosemgrep: express-path-join-resolve-traversal -- name built from int id + whitelisted ext
    fs.renameSync(req.file.path, newPath); // eslint-disable-line security/detect-non-literal-fs-filename -- multer temp path + server-built name
    const baseUrl = process.env.BACKEND_URL || `http://localhost:${port}`;
    photoUrl = `${baseUrl}/uploads/${newName}`;
  }

  await query('UPDATE studios SET cover_photo=$1 WHERE id=$2', [photoUrl, studioId]);
  res.json({ url: photoUrl });
});

// PATCH /api/studios/:studioId/password
app.patch('/api/studios/:studioId/password', requireAuth, async (req, res) => {
  const studioId = Number(req.params.studioId);
  if (!Number.isInteger(studioId)) return res.status(400).json({ error: 'Invalid studio id' });
  if (!ownsStudio(req, studioId)) return res.status(403).json(FORBIDDEN);
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) return res.status(400).json({ error: 'currentPassword and newPassword required' });
  if (newPassword.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });
  try {
    const r = await query('SELECT password FROM studios WHERE id=$1', [studioId]);
    if (!r.rows.length) return res.status(404).json({ error: 'Studio not found' });
    const ok = await bcrypt.compare(currentPassword, r.rows[0].password);
    if (!ok) return res.status(401).json({ error: 'Current password is incorrect' });
    const hashed = await bcrypt.hash(newPassword, 10);
    await query('UPDATE studios SET password=$1 WHERE id=$2', [hashed, studioId]);
    res.json({ message: 'Password updated successfully' });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/studios/:studioId/classes
app.post('/api/studios/:studioId/classes', requireAuth, async (req, res) => {
  const studioId = Number(req.params.studioId);
  const { name, datetime, sport_type, credit_cost, capacity } = req.body || {};
  if (!Number.isInteger(studioId)) return res.status(400).json({ error: 'Invalid studio id' });
  if (!ownsStudio(req, studioId)) return res.status(403).json(FORBIDDEN);
  if (!name || !datetime) return res.status(400).json({ error: 'name and datetime are required' });
  const creditCost = parseCreditCost(credit_cost);
  if (creditCost === null) return res.status(400).json({ error: `credit_cost must be a whole number between 0 and ${MAX_CREDIT_COST}` });
  const cap = parseCapacity(capacity);
  if (cap === undefined) return res.status(400).json({ error: 'capacity must be a positive whole number' });
  try {
    const r = await query(
      `INSERT INTO classes (studio_id, name, datetime, sport_type, credit_cost, capacity)
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING id,name,datetime,sport_type,credit_cost,capacity`,
      [studioId, name.trim(), new Date(datetime), sport_type || null, creditCost, cap]
    );
    res.status(201).json({ class: r.rows[0] });
  } catch (e) {
    console.error('create class error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/classes/:classId
app.patch('/api/classes/:classId', requireAuth, async (req, res) => {
  const classId = Number(req.params.classId);
  if (!Number.isInteger(classId)) return res.status(400).json({ error: 'Invalid class id' });
  const owner = await query('SELECT studio_id FROM classes WHERE id=$1', [classId]);
  if (!owner.rows.length) return res.status(404).json({ error: 'Class not found' });
  if (!ownsStudio(req, owner.rows[0].studio_id)) return res.status(403).json(FORBIDDEN);
  const fields = [], values = [];
  let idx = 1;
  for (const [k, v] of Object.entries(req.body || {})) {
    if (['name','datetime','sport_type','credit_cost','capacity'].includes(k)) {
      let val = v;
      if (k === 'datetime') val = new Date(v);
      if (k === 'credit_cost') {
        val = parseCreditCost(v, null);
        if (val === null) return res.status(400).json({ error: `credit_cost must be a whole number between 0 and ${MAX_CREDIT_COST}` });
      }
      if (k === 'capacity') {
        val = parseCapacity(v);
        if (val === undefined) return res.status(400).json({ error: 'capacity must be a positive whole number' });
      }
      fields.push(`${k}=$${idx++}`);
      values.push(val);
    }
  }
  if (!fields.length) return res.status(400).json({ error: 'No valid fields to update' });
  try {
    const r = await query(
      `UPDATE classes SET ${fields.join(',')} WHERE id=$${idx} RETURNING id,name,datetime,sport_type,credit_cost,capacity`,
      [...values, classId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Class not found' });
    res.json({ class: r.rows[0] });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/classes/:classId/attendees — studio sees who booked
app.get('/api/classes/:classId/attendees', requireAuth, async (req, res) => {
  const classId = Number(req.params.classId);
  if (!Number.isInteger(classId)) return res.status(400).json({ error: 'Invalid class id' });
  try {
    const cls = await query('SELECT studio_id FROM classes WHERE id=$1', [classId]);
    if (!cls.rows.length) return res.status(404).json({ error: 'Class not found' });
    if (req.user.role !== 'studio' || req.user.id !== cls.rows[0].studio_id)
      return res.status(403).json({ error: 'Forbidden' });
    const r = await query(
      `SELECT u.id, u.name, u.email, u.phone, b.id AS booking_id, b.timestamp
       FROM bookings b JOIN users u ON u.id = b.user_id
       WHERE b.class_id=$1 ORDER BY b.timestamp ASC`,
      [classId]
    );
    res.json({ attendees: r.rows });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/classes/:classId
app.delete('/api/classes/:classId', requireAuth, async (req, res) => {
  const classId = Number(req.params.classId);
  if (!Number.isInteger(classId)) return res.status(400).json({ error: 'Invalid class id' });
  try {
    const owner = await query('SELECT studio_id FROM classes WHERE id=$1', [classId]);
    if (!owner.rows.length) return res.status(404).json({ error: 'Class not found' });
    if (!ownsStudio(req, owner.rows[0].studio_id)) return res.status(403).json(FORBIDDEN);
    const r = await query('DELETE FROM classes WHERE id=$1 RETURNING id', [classId]);
    if (!r.rows.length) return res.status(404).json({ error: 'Class not found' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// STUDIO ANALYTICS
// =====================

// GET /api/studios/:studioId/analytics
app.get('/api/studios/:studioId/analytics', requireAuth, async (req, res) => {
  const studioId = Number(req.params.studioId);
  if (!Number.isInteger(studioId)) return res.status(400).json({ error: 'Invalid studio id' });
  if (!ownsStudio(req, studioId)) return res.status(403).json(FORBIDDEN);
  try {
    const r = await query(
      `SELECT c.id, c.name, c.datetime, c.credit_cost, c.capacity,
              COUNT(b.id)::int AS booking_count
         FROM classes c
         LEFT JOIN bookings b ON b.class_id = c.id
        WHERE c.studio_id = $1
        GROUP BY c.id
        ORDER BY c.datetime DESC`,
      [studioId]
    );
    const classes = r.rows;
    const totalBookings = classes.reduce((s, c) => s + c.booking_count, 0);
    const totalRevenue = classes.reduce((s, c) => s + c.booking_count * c.credit_cost, 0);
    res.json({ classes, totalBookings, totalRevenue });
  } catch (e) {
    console.error('analytics error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// STUDIO MESSAGING
// =====================

// POST /api/classes/:classId/message  — studio sends a message to all booked users
app.post('/api/classes/:classId/message', requireAuth, writeLimiter, async (req, res) => {
  const classId = Number(req.params.classId);
  if (!Number.isInteger(classId)) return res.status(400).json({ error: 'Invalid class id' });
  const { message } = req.body || {};
  if (!message || !message.trim()) return res.status(400).json({ error: 'Message is required' });

  try {
    // Get class + studio info
    const clsRes = await query(
      `SELECT c.id, c.name, c.datetime, s.id AS studio_id, s.name AS studio_name
         FROM classes c JOIN studios s ON s.id = c.studio_id WHERE c.id=$1`,
      [classId]
    );
    if (!clsRes.rows.length) return res.status(404).json({ error: 'Class not found' });
    const cls = clsRes.rows[0];
    if (!ownsStudio(req, cls.studio_id)) return res.status(403).json(FORBIDDEN);

    // Get all booked users (with phone for WhatsApp)
    const usersRes = await query(
      `SELECT u.id, u.name, u.email, u.phone, u.email_prefs
         FROM bookings b JOIN users u ON u.id = b.user_id
        WHERE b.class_id=$1`,
      [classId]
    );
    const bookedUsers = usersRes.rows;
    if (!bookedUsers.length) return res.json({ ok: true, sent: 0, message: 'No users booked for this class' });

    const friendlyDate = new Date(cls.datetime).toLocaleDateString('en-US', { timeZone: ISRAEL_TZ,
      weekday: 'long', month: 'long', day: 'numeric'
    });
    const friendlyTime = new Date(cls.datetime).toLocaleTimeString('en-US', { timeZone: ISRAEL_TZ,
      hour: '2-digit', minute: '2-digit'
    });

    const html = `
      <div style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">
        <h2 style="color:${BRAND.accent}">Message from ${esc(cls.studio_name)} 📣</h2>
        <p>You have a message regarding your upcoming class:</p>
        <div style="background:${BRAND.soft};border-radius:12px;padding:16px;margin:16px 0">
          <p style="margin:0 0 6px"><strong>${esc(cls.name)}</strong></p>
          <p style="margin:0;color:#555">📅 ${friendlyDate} · ${friendlyTime}</p>
        </div>
        <div style="background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:16px;margin:16px 0">
          <p style="white-space:pre-wrap;margin:0;color:#1a1a1a">${esc(message.trim())}</p>
        </div>
        <hr style="border:none;border-top:1px solid #eee;margin:24px 0">
        <p style="color:#aaa;font-size:12px">FitFlex — your fitness marketplace</p>
      </div>`;

    const whatsappText = `📣 *${cls.studio_name}* — message for *${cls.name}* (${friendlyDate} ${friendlyTime}):\n\n${message.trim()}`;

    let emailsSent = 0, whatsappSent = 0;

    await Promise.all(bookedUsers.map(async user => {
      // In-app notification
      await createNotification({
        recipientType: 'user',
        recipientId: user.id,
        type: 'message',
        title: `Message from ${cls.studio_name}`,
        body: message.trim().length > 100 ? message.trim().slice(0, 100) + '…' : message.trim(),
      });

      // Email (respect user's notification preference)
      if (user.email_prefs?.messages !== false) {
        await sendEmail({ to: user.email, subject: oneLine(`Message from ${cls.studio_name}: ${cls.name}`), html });
        emailsSent++;
      }

      // WhatsApp (only if user has phone + Twilio configured)
      if (twilioClient && user.phone) {
        const e164 = user.phone.replace(/\s+/g, '').replace(/^00/, '+');
        try {
          await twilioClient.messages.create({
            from: TWILIO_WHATSAPP_FROM,
            to: `whatsapp:${e164}`,
            body: whatsappText,
          });
          whatsappSent++;
        } catch (err) {
          console.error(`[whatsapp] Failed for ${user.phone}:`, err.message);
        }
      }
    }));

    res.json({ ok: true, sent: bookedUsers.length, emailsSent, whatsappSent });
  } catch (e) {
    console.error('class message error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// STRIPE PAYMENTS
// =====================

// GET /api/credit-packs  — list available packs (public)
app.get('/api/credit-packs', (req, res) => {
  res.json({ packs: CREDIT_PACKS });
});

// POST /api/payments/create-session  — create Stripe Checkout session
app.post('/api/payments/create-session', requireUser, writeLimiter, async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Payments not configured' });
  const { pack_id } = req.body || {};
  const user_id = req.user.id; // never trust a user_id from the body
  const pack = CREDIT_PACKS.find(p => p.id === pack_id);
  if (!pack) return res.status(400).json({ error: 'Invalid credit pack' });

  // Verify user exists
  const userRes = await query('SELECT id, email FROM users WHERE id=$1', [user_id]);
  if (!userRes.rows.length) return res.status(404).json({ error: 'User not found' });

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'usd',
          product_data: {
            name: `FitFlex ${pack.label}`,
            description: `${pack.credits} credits · valid for 1 year`,
          },
          unit_amount: pack.price_cents,
        },
        quantity: 1,
      }],
      mode: 'payment',
      success_url: `${process.env.FRONTEND_URL}/dashboard?payment=success`,
      cancel_url: `${process.env.FRONTEND_URL}/pricing?payment=cancelled`,
      metadata: {
        user_id: String(user_id),
        pack_id: pack.id,
        credits: String(pack.credits),
      },
    });
    res.json({ url: session.url });
  } catch (e) {
    console.error('Stripe session error:', e);
    res.status(500).json({ error: 'Payment session failed' });
  }
});

// POST /api/payments/webhook  — Stripe webhook (raw body required)
app.post('/api/payments/webhook',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    if (!stripe) return res.status(503).send('Not configured');
    const sig = req.headers['stripe-signature'];
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
    } catch (err) {
      console.error('Webhook signature error:', err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      if (session.payment_status === 'paid') {
        const userId = Number(session.metadata?.user_id);
        const pack = CREDIT_PACKS.find(p => p.id === session.metadata?.pack_id);
        if (!Number.isInteger(userId) || !pack) {
          console.error('[stripe] Session missing valid metadata:', session.id);
          return res.json({ received: true });
        }
        const credits = pack.credits; // trust our own pack table, not metadata
        const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000); // 1 year

        try {
          const granted = await withTransaction(async (client) => {
            // Stripe retries webhooks. The unique index on stripe_session_id makes
            // the insert a no-op for a session we've already processed.
            const ins = await client.query(
              `INSERT INTO credit_purchases (user_id, credits, amount_cents, stripe_session_id, expires_at)
               VALUES ($1,$2,$3,$4,$5)
               ON CONFLICT (stripe_session_id) DO NOTHING
               RETURNING id`,
              [userId, credits, pack.price_cents, session.id, expiresAt]
            );
            if (!ins.rows.length) return false;
            await client.query('UPDATE users SET credits=credits+$1 WHERE id=$2', [credits, userId]);
            return true;
          });
          console.log(granted
            ? `[stripe] +${credits} credits for user ${userId}`
            : `[stripe] Duplicate webhook for session ${session.id} — ignored`);
        } catch (e) {
          console.error('[stripe] Credit update failed:', e);
          // Non-2xx makes Stripe retry later instead of silently losing the purchase.
          return res.status(500).json({ error: 'Credit update failed' });
        }
      }
    }
    res.json({ received: true });
  }
);

// GET /api/users/:userId/purchases  — credit purchase history
app.get('/api/users/:userId/purchases', requireAuth, async (req, res) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId)) return res.status(400).json({ error: 'Invalid user id' });
  if (!ownsUser(req, userId)) return res.status(403).json(FORBIDDEN);
  try {
    const r = await query(
      `SELECT id, credits, amount_cents, expires_at, created_at
         FROM credit_purchases WHERE user_id=$1 ORDER BY created_at DESC`,
      [userId]
    );
    res.json({ purchases: r.rows });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// APPOINTMENT SLOTS
// =====================

// GET /api/studios/:id/slots?from=ISO&to=ISO  — get slots for a week range
app.get('/api/studios/:id/slots', async (req, res) => {
  const studioId = Number(req.params.id);
  if (!Number.isInteger(studioId)) return res.status(400).json({ error: 'Invalid studio id' });
  const { from, to } = req.query;
  // Which slots *I* booked — derived from the session, never from a query param
  // (?userId= let anyone see any user's appointment bookings).
  const viewer = optionalAuth(req);
  const userId = viewer?.role === 'user' ? viewer.id : null;
  try {
    let sql = `
      SELECT s.id, s.datetime, s.duration_minutes, s.capacity, s.credit_cost, s.notes,
             COUNT(sb.id)::int AS booked_count
        FROM appointment_slots s
        LEFT JOIN slot_bookings sb ON sb.slot_id = s.id
       WHERE s.studio_id = $1`;
    const params = [studioId];
    let idx = 2;
    if (from) { sql += ` AND s.datetime >= $${idx++}`; params.push(from); }
    if (to)   { sql += ` AND s.datetime <= $${idx++}`; params.push(to); }
    sql += ' GROUP BY s.id ORDER BY s.datetime ASC';

    const r = await query(sql, params);

    // If userId provided, also fetch which slots this user has booked
    let userBookedSlotIds = new Set();
    if (userId) {
      const ub = await query(
        'SELECT slot_id FROM slot_bookings WHERE user_id=$1',
        [Number(userId)]
      );
      userBookedSlotIds = new Set(ub.rows.map(r => r.slot_id));
    }

    const slots = r.rows.map(slot => ({
      ...slot,
      is_full: slot.booked_count >= slot.capacity,
      booked_by_user: userBookedSlotIds.has(slot.id),
    }));

    res.json({ slots });
  } catch (e) {
    console.error('get slots error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/studios/:id/slots  — create a slot (studio auth)
app.post('/api/studios/:id/slots', requireAuth, async (req, res) => {
  const studioId = Number(req.params.id);
  if (!ownsStudio(req, studioId)) return res.status(403).json(FORBIDDEN);
  const { datetime, duration_minutes, capacity, credit_cost, notes } = req.body || {};
  if (!datetime) return res.status(400).json({ error: 'datetime is required' });
  const creditCost = parseCreditCost(credit_cost);
  if (creditCost === null) return res.status(400).json({ error: `credit_cost must be a whole number between 0 and ${MAX_CREDIT_COST}` });
  const cap = parseCapacity(capacity);
  if (cap === undefined) return res.status(400).json({ error: 'capacity must be a positive whole number' });
  try {
    const r = await query(
      `INSERT INTO appointment_slots (studio_id, datetime, duration_minutes, capacity, credit_cost, notes)
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING *`,
      [studioId, new Date(datetime), duration_minutes || await studioProfile.defaultSlotMinutes(studioId), cap ?? 1, creditCost, notes || null]
    );
    res.status(201).json({ slot: r.rows[0] });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/slots/:id  — delete a slot (studio auth)
app.delete('/api/slots/:id', requireAuth, async (req, res) => {
  const slotId = Number(req.params.id);
  try {
    const owner = await query('SELECT studio_id FROM appointment_slots WHERE id=$1', [slotId]);
    if (!owner.rows.length) return res.status(404).json({ error: 'Slot not found' });
    if (!ownsStudio(req, owner.rows[0].studio_id)) return res.status(403).json(FORBIDDEN);
    const mail = await studioProfile.slotEmailRows(slotId);
    // Members who had booked it get their credits back and are told; before, the booking
    // just disappeared with the slot.
    await withTransaction(async (client) => {
      const del = await client.query(
        `DELETE FROM slot_bookings sb USING appointment_slots s
          WHERE sb.slot_id=$1 AND s.id=sb.slot_id
         RETURNING sb.user_id, GREATEST(COALESCE(sb.credits_paid, s.credit_cost, 0), 0) AS refund`,
        [slotId]
      );
      for (const b of del.rows) {
        await client.query('UPDATE users SET credits=credits+$1 WHERE id=$2', [b.refund, b.user_id]);
      }
      await client.query('DELETE FROM appointment_slots WHERE id=$1', [slotId]);
    });
    for (const m of mail) {
      await createNotification({
        recipientType: 'user', recipientId: m.user_id, type: 'cancellation',
        title: `${m.studio_name} cancelled your appointment`, body: 'Any credits you paid have been refunded.',
      });
    }
    if (mail.length) {
      await studioProfile.notifyCancellation(mail, 'studio')
        .catch(err => console.error('[email] slot cancellation email error:', err.message));
    }
    res.json({ ok: true, cancelled: mail.length });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/slots/:id/book  — user books a slot
app.post('/api/slots/:id/book', requireUser, writeLimiter, async (req, res) => {
  const slotId = Number(req.params.id);
  const userId = req.user.id;
  if (!Number.isInteger(slotId)) return res.status(400).json({ error: 'Invalid slot id' });
  try {
    const s = await withTransaction(async (client) => {
      // Lock the slot so concurrent bookings can't exceed capacity.
      const slot = await client.query('SELECT * FROM appointment_slots WHERE id=$1 FOR UPDATE', [slotId]);
      if (!slot.rows.length) throw new HttpError(404, 'Slot not found');
      const s = slot.rows[0];
      const cost = Math.max(0, s.credit_cost ?? 0);

      const userRes = await client.query('SELECT credits FROM users WHERE id=$1 FOR UPDATE', [userId]);
      if (!userRes.rows.length) throw new HttpError(404, 'User not found');

      const already = await client.query('SELECT 1 FROM slot_bookings WHERE slot_id=$1 AND user_id=$2', [slotId, userId]);
      if (already.rows.length) throw new HttpError(409, 'You have already booked this slot');

      const booked = await client.query('SELECT COUNT(*)::int AS c FROM slot_bookings WHERE slot_id=$1', [slotId]);
      if (booked.rows[0].c >= s.capacity) throw new HttpError(400, 'This slot is fully booked');

      if (userRes.rows[0].credits < cost) {
        throw new HttpError(400, `Not enough credits. You have ${userRes.rows[0].credits}, slot costs ${cost}.`);
      }

      await client.query(
        'INSERT INTO slot_bookings (slot_id, user_id, credits_paid) VALUES ($1,$2,$3)',
        [slotId, userId, cost]
      );
      await client.query('UPDATE users SET credits=credits-$1 WHERE id=$2', [cost, userId]);
      return s;
    });

    // Notify studio
    const userNameRes = await query('SELECT name FROM users WHERE id=$1', [userId]);
    const friendlyTime = new Date(s.datetime).toLocaleDateString('en-US', { timeZone: ISRAEL_TZ, weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    await createNotification({
      recipientType: 'studio',
      recipientId: s.studio_id,
      type: 'booking',
      title: `Appointment booked: ${friendlyTime}`,
      body: `${userNameRes.rows[0]?.name} booked a ${s.duration_minutes}min appointment slot.`,
    });
    // The member's language (for their emails), then a confirmation to the member and an
    // email to the studio. Neither may fail the booking, which is already done.
    try {
      await studioProfile.recordBookingLang(slotId, userId, bookingLang(req));
      await studioProfile.notifyBooking(slotId, userId);
    } catch (err) {
      console.error('[email] slot booking email error:', err.message);
    }

    res.status(201).json({ ok: true });
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error('book slot error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/slots/:id/book  — user cancels a slot booking
app.delete('/api/slots/:id/book', requireUser, writeLimiter, async (req, res) => {
  const slotId = Number(req.params.id);
  const userId = req.user.id;
  if (!Number.isInteger(slotId)) return res.status(400).json({ error: 'Invalid slot id' });
  try {
    // Read the emails' details first: the booking (and the member's language) is about to go.
    const mail = await studioProfile.slotEmailRows(slotId, [userId]);
    await withTransaction(async (client) => {
      // Refund ONLY if a booking row was actually deleted. Previously the refund
      // ran unconditionally, so repeating this call minted unlimited credits.
      const del = await client.query(
        `DELETE FROM slot_bookings sb
          USING appointment_slots s
          WHERE sb.slot_id=$1 AND sb.user_id=$2 AND s.id=sb.slot_id
         RETURNING COALESCE(sb.credits_paid, s.credit_cost) AS refund`,
        [slotId, userId]
      );
      if (!del.rows.length) throw new HttpError(404, 'You have no booking for this slot');
      const refund = Math.max(0, del.rows[0].refund ?? 0);
      await client.query('UPDATE users SET credits=credits+$1 WHERE id=$2', [refund, userId]);
    });
    if (mail[0]) {
      await createNotification({
        recipientType: 'studio', recipientId: mail[0].studio_id, type: 'cancellation',
        title: 'Appointment cancelled', body: `${mail[0].user_name} cancelled their appointment.`,
      });
      await studioProfile.notifyCancellation(mail, 'member')
        .catch(err => console.error('[email] slot cancellation email error:', err.message));
    }
    res.json({ ok: true });
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error('cancel slot error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// GROUP EVENTS
// =====================

// GET /api/groups/:id/events
app.get('/api/groups/:id/events', async (req, res) => {
  const groupId = Number(req.params.id);
  if (!Number.isInteger(groupId)) return res.status(400).json({ error: 'Invalid group id' });
  try {
    const r = await query(
      `SELECT e.id, e.title, e.description, e.datetime, e.location, e.created_at,
              u.name AS creator_name,
              COUNT(CASE WHEN er.status='going' THEN 1 END)::int AS going_count,
              COUNT(CASE WHEN er.status='maybe' THEN 1 END)::int AS maybe_count
         FROM group_events e
         LEFT JOIN users u ON u.id = e.creator_id
         LEFT JOIN event_rsvps er ON er.event_id = e.id
        WHERE e.group_id = $1
        GROUP BY e.id, u.name
        ORDER BY e.datetime ASC`,
      [groupId]
    );
    res.json({ events: r.rows });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/events/:id  — event detail + RSVPs
app.get('/api/events/:id', async (req, res) => {
  const eventId = Number(req.params.id);
  if (!Number.isInteger(eventId)) return res.status(400).json({ error: 'Invalid event id' });
  try {
    const e = await query(
      `SELECT ge.*, u.name AS creator_name, g.name AS group_name, g.id AS group_id, g.cover_emoji
         FROM group_events ge
         LEFT JOIN users u ON u.id = ge.creator_id
         JOIN groups g ON g.id = ge.group_id
        WHERE ge.id = $1`,
      [eventId]
    );
    if (!e.rows.length) return res.status(404).json({ error: 'Event not found' });

    const rsvps = await query(
      `SELECT er.status, er.user_id, u.name
         FROM event_rsvps er JOIN users u ON u.id = er.user_id
        WHERE er.event_id = $1
        ORDER BY er.created_at ASC`,
      [eventId]
    );
    res.json({ event: e.rows[0], rsvps: rsvps.rows });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/groups/:id/events  — create event (group admin only)
app.post('/api/groups/:id/events', requireUser, async (req, res) => {
  const groupId = Number(req.params.id);
  const userId = req.user.id;
  const { title, description, datetime, location } = req.body || {};
  if (!title || !datetime) return res.status(400).json({ error: 'title and datetime are required' });
  try {
    const member = await query(
      'SELECT role FROM group_members WHERE group_id=$1 AND user_id=$2',
      [groupId, userId]
    );
    if (!member.rows.length || member.rows[0].role !== 'admin') {
      return res.status(403).json({ error: 'Only group admins can create events' });
    }
    const r = await query(
      `INSERT INTO group_events (group_id, creator_id, title, description, datetime, location)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [groupId, userId, title.trim(), description || null, new Date(datetime), location || null]
    );
    const event = r.rows[0];

    // Notify all group members
    const members = await query(
      'SELECT user_id FROM group_members WHERE group_id=$1 AND user_id!=$2',
      [groupId, userId]
    );
    const groupInfo = await query('SELECT name FROM groups WHERE id=$1', [groupId]);
    const groupName = groupInfo.rows[0]?.name || 'your group';
    const friendlyDate = new Date(datetime).toLocaleDateString('en-US', { timeZone: ISRAEL_TZ, weekday: 'short', month: 'short', day: 'numeric' });
    const friendlyTime = new Date(datetime).toLocaleTimeString('en-US', { timeZone: ISRAEL_TZ, hour: '2-digit', minute: '2-digit' });

    await Promise.all(members.rows.map(m =>
      createNotification({
        recipientType: 'user',
        recipientId: m.user_id,
        type: 'event',
        title: `New event in ${groupName}`,
        body: `${title} — ${friendlyDate} at ${friendlyTime}${location ? ' · ' + location : ''}`,
      })
    ));

    res.status(201).json({ event });
  } catch (e) {
    console.error('create event error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/events/:id  — update event (admin only)
app.patch('/api/events/:id', requireUser, async (req, res) => {
  const eventId = Number(req.params.id);
  const userId = req.user.id;
  try {
    // Check if user is admin of the group this event belongs to
    const check = await query(
      `SELECT gm.role FROM group_events ge
         JOIN group_members gm ON gm.group_id = ge.group_id AND gm.user_id = $2
        WHERE ge.id = $1`,
      [eventId, userId]
    );
    if (!check.rows.length || check.rows[0].role !== 'admin') {
      return res.status(403).json({ error: 'Only group admins can edit events' });
    }
    const allowed = ['title', 'description', 'datetime', 'location'];
    const fields = [], values = [];
    let idx = 1;
    for (const [k, v] of Object.entries(req.body || {})) {
      if (allowed.includes(k)) {
        fields.push(`${k}=$${idx++}`);
        values.push(k === 'datetime' ? new Date(v) : v);
      }
    }
    if (!fields.length) return res.status(400).json({ error: 'No valid fields' });
    const r = await query(
      `UPDATE group_events SET ${fields.join(',')} WHERE id=$${idx} RETURNING *`,
      [...values, eventId]
    );
    res.json({ event: r.rows[0] });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/events/:id  — delete event (admin only)
app.delete('/api/events/:id', requireUser, async (req, res) => {
  const eventId = Number(req.params.id);
  const userId = req.user.id;
  try {
    const check = await query(
      `SELECT gm.role FROM group_events ge
         JOIN group_members gm ON gm.group_id = ge.group_id AND gm.user_id = $2
        WHERE ge.id = $1`,
      [eventId, userId]
    );
    if (!check.rows.length || check.rows[0].role !== 'admin') {
      return res.status(403).json({ error: 'Only group admins can delete events' });
    }
    await query('DELETE FROM group_events WHERE id=$1', [eventId]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/events/:id/rsvp  — RSVP to an event
app.post('/api/events/:id/rsvp', requireUser, async (req, res) => {
  const eventId = Number(req.params.id);
  const userId = req.user.id;
  const { status } = req.body || {};
  if (!['going', 'maybe', 'not_going'].includes(status)) {
    return res.status(400).json({ error: 'status must be going, maybe, or not_going' });
  }
  try {
    await query(
      `INSERT INTO event_rsvps (event_id, user_id, status)
       VALUES ($1,$2,$3)
       ON CONFLICT (event_id, user_id) DO UPDATE SET status=$3`,
      [eventId, userId, status]
    );
    res.json({ ok: true, status });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/events/:id/rsvp  — remove RSVP
app.delete('/api/events/:id/rsvp', requireUser, async (req, res) => {
  const eventId = Number(req.params.id);
  const userId = req.user.id;
  try {
    await query('DELETE FROM event_rsvps WHERE event_id=$1 AND user_id=$2', [eventId, userId]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// GROUP FEED (POSTS + COMMENTS)
// =====================

// GET /api/groups/:id/posts
app.get('/api/groups/:id/posts', async (req, res) => {
  const groupId = Number(req.params.id);
  if (!Number.isInteger(groupId)) return res.status(400).json({ error: 'Invalid group id' });
  try {
    // Check feed visibility
    const groupRes = await query('SELECT is_feed_public FROM groups WHERE id=$1', [groupId]);
    if (!groupRes.rows.length) return res.status(404).json({ error: 'Group not found' });

    if (!groupRes.rows[0].is_feed_public) {
      // Feed is private — must be a member
      const user = optionalAuth(req);
      // Studios can't be group members; their id would collide with a users.id.
      if (!user || user.role !== 'user') return res.status(403).json({ error: 'This group\'s feed is private', feedPrivate: true });
      const membership = await query(
        'SELECT 1 FROM group_members WHERE group_id=$1 AND user_id=$2',
        [groupId, user.id]
      );
      if (!membership.rows.length) {
        return res.status(403).json({ error: 'Join the group to see the feed', feedPrivate: true });
      }
    }

    const r = await query(
      `SELECT p.id, p.content, p.created_at,
              u.id AS user_id, u.name AS user_name,
              COUNT(c.id)::int AS comment_count
         FROM group_posts p
         JOIN users u ON u.id = p.user_id
         LEFT JOIN post_comments c ON c.post_id = p.id
        WHERE p.group_id = $1
        GROUP BY p.id, u.id
        ORDER BY p.created_at DESC`,
      [groupId]
    );
    res.json({ posts: r.rows });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/groups/:id/posts  — create a post (members only)
app.post('/api/groups/:id/posts', requireUser, async (req, res) => {
  const groupId = Number(req.params.id);
  const userId = req.user.id;
  const { content } = req.body || {};
  if (!content || !content.trim()) return res.status(400).json({ error: 'Content is required' });
  try {
    // Must be a member
    const member = await query(
      'SELECT role FROM group_members WHERE group_id=$1 AND user_id=$2',
      [groupId, userId]
    );
    if (!member.rows.length) return res.status(403).json({ error: 'You must be a member to post' });

    const r = await query(
      `INSERT INTO group_posts (group_id, user_id, content)
       VALUES ($1,$2,$3) RETURNING id, content, created_at`,
      [groupId, userId, content.trim()]
    );
    const post = r.rows[0];
    const userRes = await query('SELECT name FROM users WHERE id=$1', [userId]);
    const userName = userRes.rows[0]?.name;

    // Notify other members
    const others = await query(
      'SELECT user_id FROM group_members WHERE group_id=$1 AND user_id!=$2',
      [groupId, userId]
    );
    const groupRes = await query('SELECT name FROM groups WHERE id=$1', [groupId]);
    const groupName = groupRes.rows[0]?.name || 'your group';
    const preview = content.trim().length > 80 ? content.trim().slice(0, 80) + '…' : content.trim();

    await Promise.all(others.rows.map(m =>
      createNotification({
        recipientType: 'user',
        recipientId: m.user_id,
        type: 'post',
        title: `${userName} posted in ${groupName}`,
        body: preview,
      })
    ));

    res.status(201).json({ post: { ...post, user_id: userId, user_name: userName, comment_count: 0 } });
  } catch (e) {
    console.error('create post error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/posts/:id  — delete post (author or group admin)
app.delete('/api/posts/:id', requireUser, async (req, res) => {
  const postId = Number(req.params.id);
  const userId = req.user.id;
  try {
    const post = await query(
      `SELECT p.user_id, p.group_id, gm.role
         FROM group_posts p
         LEFT JOIN group_members gm ON gm.group_id = p.group_id AND gm.user_id = $2
        WHERE p.id = $1`,
      [postId, userId]
    );
    if (!post.rows.length) return res.status(404).json({ error: 'Post not found' });
    const { user_id, role } = post.rows[0];
    if (user_id !== userId && role !== 'admin') {
      return res.status(403).json({ error: 'Not authorised to delete this post' });
    }
    await query('DELETE FROM group_posts WHERE id=$1', [postId]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/posts/:id/comments
app.get('/api/posts/:id/comments', async (req, res) => {
  const postId = Number(req.params.id);
  if (!Number.isInteger(postId)) return res.status(400).json({ error: 'Invalid post id' });
  try {
    // Same visibility rule as the group feed: private feeds are members-only.
    const g = await query(
      `SELECT g.id, g.is_feed_public FROM group_posts p JOIN groups g ON g.id = p.group_id WHERE p.id=$1`,
      [postId]
    );
    if (!g.rows.length) return res.status(404).json({ error: 'Post not found' });
    if (!g.rows[0].is_feed_public) {
      const viewer = optionalAuth(req);
      const member = viewer?.role === 'user' && (await query(
        'SELECT 1 FROM group_members WHERE group_id=$1 AND user_id=$2', [g.rows[0].id, viewer.id]
      )).rows.length;
      if (!member) return res.status(403).json({ error: 'Join the group to see comments', feedPrivate: true });
    }
    const r = await query(
      `SELECT c.id, c.content, c.created_at, u.id AS user_id, u.name AS user_name
         FROM post_comments c JOIN users u ON u.id = c.user_id
        WHERE c.post_id = $1
        ORDER BY c.created_at ASC`,
      [postId]
    );
    res.json({ comments: r.rows });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/posts/:id/comments  — add a comment
app.post('/api/posts/:id/comments', requireUser, async (req, res) => {
  const postId = Number(req.params.id);
  const userId = req.user.id;
  const { content } = req.body || {};
  if (!content || !content.trim()) return res.status(400).json({ error: 'Content is required' });
  try {
    // Check user is a member of the group this post belongs to
    const check = await query(
      `SELECT gm.role FROM group_posts p
         JOIN group_members gm ON gm.group_id = p.group_id AND gm.user_id = $2
        WHERE p.id = $1`,
      [postId, userId]
    );
    if (!check.rows.length) return res.status(403).json({ error: 'You must be a group member to comment' });

    const r = await query(
      `INSERT INTO post_comments (post_id, user_id, content)
       VALUES ($1,$2,$3) RETURNING id, content, created_at`,
      [postId, userId, content.trim()]
    );
    const userRes = await query('SELECT name FROM users WHERE id=$1', [userId]);

    // Notify the post author (if not the commenter)
    const postRes = await query('SELECT user_id FROM group_posts WHERE id=$1', [postId]);
    const postAuthorId = postRes.rows[0]?.user_id;
    if (postAuthorId && postAuthorId !== userId) {
      const preview = content.trim().length > 80 ? content.trim().slice(0, 80) + '…' : content.trim();
      await createNotification({
        recipientType: 'user',
        recipientId: postAuthorId,
        type: 'comment',
        title: `${userRes.rows[0]?.name} commented on your post`,
        body: preview,
      });
    }

    res.status(201).json({
      comment: { ...r.rows[0], user_id: userId, user_name: userRes.rows[0]?.name }
    });
  } catch (e) {
    console.error('comment error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/comments/:id  — delete comment (author or admin)
app.delete('/api/comments/:id', requireUser, async (req, res) => {
  const commentId = Number(req.params.id);
  const userId = req.user.id;
  try {
    const c = await query(
      `SELECT c.user_id, gm.role
         FROM post_comments c
         JOIN group_posts p ON p.id = c.post_id
         LEFT JOIN group_members gm ON gm.group_id = p.group_id AND gm.user_id = $2
        WHERE c.id = $1`,
      [commentId, userId]
    );
    if (!c.rows.length) return res.status(404).json({ error: 'Comment not found' });
    if (c.rows[0].user_id !== userId && c.rows[0].role !== 'admin') {
      return res.status(403).json({ error: 'Not authorised' });
    }
    await query('DELETE FROM post_comments WHERE id=$1', [commentId]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// NOTIFICATIONS
// =====================

// Helper: create a notification
async function createNotification({ recipientType, recipientId, type, title, body }) {
  try {
    await query(
      `INSERT INTO notifications (recipient_type, recipient_id, type, title, body)
       VALUES ($1,$2,$3,$4,$5)`,
      [recipientType, recipientId, type, title, body]
    );
  } catch (e) {
    console.error('[notification] Failed to create:', e.message);
  }
}

// GET /api/notifications  — get notifications for the logged-in user/studio
app.get('/api/notifications', requireAuth, async (req, res) => {
  const { id, role } = req.user;
  const recipientType = role === 'studio' ? 'studio' : 'user';
  try {
    const r = await query(
      `SELECT id, type, title, body, read, created_at
         FROM notifications
        WHERE recipient_type=$1 AND recipient_id=$2
        ORDER BY created_at DESC
        LIMIT 50`,
      [recipientType, id]
    );
    const unread = r.rows.filter(n => !n.read).length;
    res.json({ notifications: r.rows, unread });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/notifications/read-all  — mark all as read
app.patch('/api/notifications/read-all', requireAuth, async (req, res) => {
  const { id, role } = req.user;
  const recipientType = role === 'studio' ? 'studio' : 'user';
  try {
    await query(
      `UPDATE notifications SET read=true
        WHERE recipient_type=$1 AND recipient_id=$2 AND read=false`,
      [recipientType, id]
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/notifications/:id/read  — mark one as read
app.patch('/api/notifications/:id/read', requireAuth, async (req, res) => {
  try {
    await query(
      'UPDATE notifications SET read=true WHERE id=$1 AND recipient_type=$2 AND recipient_id=$3',
      [req.params.id, req.user.role, req.user.id]
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// NUTRITION TRACKING  (users only)
// =====================

// Guard: nutrition is a member-only feature (studios don't have food logs).
function requireUserRole(req, res) {
  if (req.user?.role !== 'user') { res.status(403).json(FORBIDDEN); return false; }
  return true;
}

// Coerce to a non-negative number, capped to keep the NUMERIC(7,1) column safe.
function macroNum(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, 99999);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// GET /api/nutrition?date=YYYY-MM-DD — a day's entries, totals, and the user's goal
app.get('/api/nutrition', requireAuth, async (req, res) => {
  if (!requireUserRole(req, res)) return;
  const date = DATE_RE.test(req.query.date || '') ? req.query.date : null;
  try {
    const params = [req.user.id];
    let where = 'user_id=$1';
    if (date) { params.push(date); where += ` AND entry_date=$2`; }
    const r = await query(
      `SELECT id, entry_date, name, protein, carbs, fat, calories, mode, created_at
         FROM nutrition_entries
        WHERE ${where}
        ORDER BY created_at ASC`,
      params
    );
    const entries = r.rows.map(e => ({
      ...e,
      protein: Number(e.protein), carbs: Number(e.carbs),
      fat: Number(e.fat), calories: Number(e.calories),
    }));
    const totals = entries.reduce((t, e) => ({
      protein: t.protein + e.protein, carbs: t.carbs + e.carbs,
      fat: t.fat + e.fat, calories: t.calories + e.calories,
    }), { protein: 0, carbs: 0, fat: 0, calories: 0 });

    const g = await query(`SELECT nutrition_goal, nutrition_profile FROM users WHERE id=$1`, [req.user.id]);
    const goal = g.rows[0]?.nutrition_goal || {};
    if (goal.water == null) goal.water = 2000;
    const w = await query(
      `SELECT ml FROM nutrition_water WHERE user_id=$1 AND entry_date=COALESCE($2::date, CURRENT_DATE)`,
      [req.user.id, date]
    );
    res.json({ entries, totals, water: w.rows[0]?.ml || 0, goal, profile: g.rows[0]?.nutrition_profile || null });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/nutrition/water — adjust the day's water total by ±ml {date?, delta}
app.post('/api/nutrition/water', requireAuth, async (req, res) => {
  if (!requireUserRole(req, res)) return;
  const date = DATE_RE.test(req.body?.date || '') ? req.body.date : null;
  const delta = Math.round(Number(req.body?.delta));
  if (!Number.isFinite(delta)) return res.status(400).json({ error: 'Invalid amount' });
  try {
    const r = await query(
      `INSERT INTO nutrition_water (user_id, entry_date, ml)
       VALUES ($1, COALESCE($2::date, CURRENT_DATE), GREATEST(0, LEAST(20000, $3)))
       ON CONFLICT (user_id, entry_date)
       DO UPDATE SET ml = GREATEST(0, LEAST(20000, nutrition_water.ml + $3))
       RETURNING ml`,
      [req.user.id, date, delta]
    );
    res.json({ water: r.rows[0].ml });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/nutrition — add an entry {date?, name, protein, carbs, fat, calories, mode}
app.post('/api/nutrition', requireAuth, async (req, res) => {
  if (!requireUserRole(req, res)) return;
  const { name, protein, carbs, fat, calories, mode } = req.body || {};
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'A food name is required' });
  }
  const date = DATE_RE.test(req.body?.date || '') ? req.body.date : null;
  const entryMode = mode === 'estimate' ? 'estimate' : 'exact';
  try {
    const r = await query(
      `INSERT INTO nutrition_entries (user_id, entry_date, name, protein, carbs, fat, calories, mode)
       VALUES ($1, COALESCE($2::date, CURRENT_DATE), $3, $4, $5, $6, $7, $8)
       RETURNING id, entry_date, name, protein, carbs, fat, calories, mode, created_at`,
      [req.user.id, date, name.trim().slice(0, 120),
       macroNum(protein), macroNum(carbs), macroNum(fat), macroNum(calories), entryMode]
    );
    const e = r.rows[0];
    res.status(201).json({ entry: {
      ...e, protein: Number(e.protein), carbs: Number(e.carbs),
      fat: Number(e.fat), calories: Number(e.calories),
    }});
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/nutrition/:id — remove one of the caller's own entries
app.delete('/api/nutrition/:id', requireAuth, async (req, res) => {
  if (!requireUserRole(req, res)) return;
  try {
    const r = await query(
      `DELETE FROM nutrition_entries WHERE id=$1 AND user_id=$2`,
      [req.params.id, req.user.id]
    );
    if (r.rowCount === 0) return res.status(404).json({ error: 'Entry not found' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/nutrition/goal — update daily targets {protein, carbs, fat, calories}
app.patch('/api/nutrition/goal', requireAuth, async (req, res) => {
  if (!requireUserRole(req, res)) return;
  try {
    // Merge onto the existing goal so a partial update never wipes other fields.
    const cur = await query(`SELECT nutrition_goal FROM users WHERE id=$1`, [req.user.id]);
    const base = cur.rows[0]?.nutrition_goal || {};
    const pick = (k, dflt) => (req.body?.[k] != null ? macroNum(req.body[k]) : (base[k] ?? dflt));
    const goal = {
      protein: pick('protein', 150),
      carbs: pick('carbs', 200),
      fat: pick('fat', 65),
      calories: pick('calories', 2000),
      water: pick('water', 2000),
    };
    await query(`UPDATE users SET nutrition_goal=$1 WHERE id=$2`,
      [JSON.stringify(goal), req.user.id]);
    res.json({ goal });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/nutrition/profile — save the private body/training profile and the
// goals computed from it (client does the math; we persist both atomically).
app.patch('/api/nutrition/profile', requireAuth, async (req, res) => {
  if (!requireUserRole(req, res)) return;
  const p = req.body?.profile || {};
  const sex = ['male', 'female', 'other'].includes(p.sex) ? p.sex : 'other';
  const goalDir = ['maintain', 'lose', 'gain'].includes(p.goalDir) ? p.goalDir : 'maintain';
  const profile = {
    sex, goalDir,
    age: macroNum(p.age),
    weight: macroNum(p.weight),
    height: macroNum(p.height),
    runsPerWeek: macroNum(p.runsPerWeek),
    runMin: macroNum(p.runMin),
    strengthPerWeek: macroNum(p.strengthPerWeek),
    strengthMin: macroNum(p.strengthMin),
  };
  try {
    const out = { profile };
    if (req.body?.goal) {
      const cur = await query(`SELECT nutrition_goal FROM users WHERE id=$1`, [req.user.id]);
      const base = cur.rows[0]?.nutrition_goal || {};
      const goal = {
        protein: macroNum(req.body.goal.protein),
        carbs: macroNum(req.body.goal.carbs),
        fat: macroNum(req.body.goal.fat),
        calories: macroNum(req.body.goal.calories),
        water: base.water ?? 2000, // preserve the separately-managed water target
      };
      await query(`UPDATE users SET nutrition_profile=$1, nutrition_goal=$2 WHERE id=$3`,
        [JSON.stringify(profile), JSON.stringify(goal), req.user.id]);
      out.goal = goal;
    } else {
      await query(`UPDATE users SET nutrition_profile=$1 WHERE id=$2`,
        [JSON.stringify(profile), req.user.id]);
    }
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// STUDIO ENQUIRIES
// =====================

// GET /api/studios/:studioId — update to include accepts_enquiries
// (already handled by the existing GET /api/studios/:studioId route — just needs the column in SELECT)

// POST /api/studios/:studioId/enquire  — user sends custom time enquiry to studio
app.post('/api/studios/:studioId/enquire', requireUser, async (req, res) => {
  const studioId = Number(req.params.studioId);
  if (!Number.isInteger(studioId)) return res.status(400).json({ error: 'Invalid studio id' });
  const { message } = req.body || {};
  if (!message || !message.trim()) return res.status(400).json({ error: 'Message is required' });

  const userId = req.user.id;
  try {
    // Check studio accepts enquiries
    const studioRes = await query(
      'SELECT id, name, accepts_enquiries FROM studios WHERE id=$1', [studioId]
    );
    if (!studioRes.rows.length) return res.status(404).json({ error: 'Studio not found' });
    if (!studioRes.rows[0].accepts_enquiries) {
      return res.status(400).json({ error: 'This studio is not accepting enquiries' });
    }

    const userRes = await query('SELECT name, email FROM users WHERE id=$1', [userId]);
    if (!userRes.rows.length) return res.status(404).json({ error: 'User not found' });
    const user = userRes.rows[0];

    // Create notification for studio
    await createNotification({
      recipientType: 'studio',
      recipientId: studioId,
      type: 'enquiry',
      title: `New enquiry from ${user.name}`,
      body: message.trim(),
    });

    // Also send email to studio (non-blocking)
    sendEmail({
      to: (await query('SELECT email FROM studios WHERE id=$1', [studioId])).rows[0]?.email,
      subject: oneLine(`New enquiry from ${user.name}`),
      html: `
        <div style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">
          <h2 style="color:${BRAND.accent}">New Enquiry 💬</h2>
          <p><strong>${esc(user.name)}</strong> (${esc(user.email)}) sent you an enquiry:</p>
          <div style="background:${BRAND.soft};border-radius:12px;padding:16px;margin:16px 0">
            <p style="white-space:pre-wrap;margin:0">${esc(message.trim())}</p>
          </div>
          <p style="color:#888;font-size:13px">Reply directly to ${esc(user.email)}</p>
          <hr style="border:none;border-top:1px solid #eee;margin:24px 0">
          <p style="color:#aaa;font-size:12px">FitFlex — your fitness marketplace</p>
        </div>`,
    }).catch(() => {});

    res.json({ ok: true, message: 'Enquiry sent!' });
  } catch (e) {
    console.error('enquiry error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/studios/:studioId — already exists, just needs accepts_enquiries in allowed fields
// (update the existing PATCH handler's allowed array)

// =====================
// COMMUNITIES (GROUPS)
// =====================

// GET /api/groups  — browse all public groups (with optional search)
app.get('/api/groups', async (req, res) => {
  const { q, sport_type, city } = req.query;
  try {
    let sql = `
      SELECT g.id, g.name, g.sport_type, g.city, g.description, g.cover_emoji,
             g.is_private, g.is_feed_public, g.created_at,
             COUNT(gm.id)::int AS member_count
        FROM groups g
        LEFT JOIN group_members gm ON gm.group_id = g.id
       WHERE g.is_private = FALSE`;
    const params = [];
    let idx = 1;
    if (q) { sql += ` AND (lower(g.name) LIKE $${idx} OR lower(g.description) LIKE $${idx})`; params.push(`%${q.toLowerCase()}%`); idx++; }
    if (sport_type) { sql += ` AND lower(g.sport_type) = $${idx}`; params.push(sport_type.toLowerCase()); idx++; }
    if (city) { sql += ` AND lower(g.city) LIKE $${idx}`; params.push(`%${city.toLowerCase()}%`); idx++; }
    sql += ' GROUP BY g.id ORDER BY member_count DESC, g.created_at DESC';
    const r = await query(sql, params);
    res.json({ groups: r.rows });
  } catch (e) {
    console.error('list groups error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/groups/:id  — group profile
app.get('/api/groups/:id', async (req, res) => {
  const groupId = Number(req.params.id);
  if (!Number.isInteger(groupId)) return res.status(400).json({ error: 'Invalid group id' });
  try {
    const g = await query(
      `SELECT g.id, g.name, g.sport_type, g.city, g.description, g.cover_emoji,
              g.is_private, g.is_feed_public, g.creator_id, g.created_at,
              COUNT(gm.id)::int AS member_count
         FROM groups g
         LEFT JOIN group_members gm ON gm.group_id = g.id
        WHERE g.id = $1 GROUP BY g.id`,
      [groupId]
    );
    if (!g.rows.length) return res.status(404).json({ error: 'Group not found' });

    const members = await query(
      `SELECT u.id, u.name, gm.role, gm.joined_at
         FROM group_members gm JOIN users u ON u.id = gm.user_id
        WHERE gm.group_id = $1
        ORDER BY gm.role DESC, gm.joined_at ASC`,
      [groupId]
    );
    res.json({ group: g.rows[0], members: members.rows });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/groups  — create a group (auth required, creator becomes admin)
app.post('/api/groups', requireUser, async (req, res) => {
  const { name, sport_type, city, description, cover_emoji, is_private } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: 'Group name is required' });
  const userId = req.user.id;
  try {
    const r = await query(
      `INSERT INTO groups (name, sport_type, city, description, cover_emoji, is_private, creator_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [name.trim(), sport_type || null, city || null, description || null, cover_emoji || '🏃', !!is_private, userId]
    );
    const group = r.rows[0];
    // Creator joins as admin
    await query(
      'INSERT INTO group_members (group_id, user_id, role) VALUES ($1,$2,$3)',
      [group.id, userId, 'admin']
    );
    res.status(201).json({ group });
  } catch (e) {
    console.error('create group error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// PATCH /api/groups/:id  — update group (admin only)
app.patch('/api/groups/:id', requireUser, async (req, res) => {
  const groupId = Number(req.params.id);
  const userId = req.user.id;
  try {
    const member = await query(
      'SELECT role FROM group_members WHERE group_id=$1 AND user_id=$2',
      [groupId, userId]
    );
    if (!member.rows.length || member.rows[0].role !== 'admin') {
      return res.status(403).json({ error: 'Only group admins can edit this group' });
    }
    const allowed = ['name', 'sport_type', 'city', 'description', 'cover_emoji', 'is_private', 'is_feed_public'];
    const fields = [], values = [];
    let idx = 1;
    for (const [k, v] of Object.entries(req.body || {})) {
      if (allowed.includes(k)) { fields.push(`${k}=$${idx++}`); values.push(v); }
    }
    if (!fields.length) return res.status(400).json({ error: 'No valid fields to update' });
    const r = await query(
      `UPDATE groups SET ${fields.join(',')} WHERE id=$${idx} RETURNING *`,
      [...values, groupId]
    );
    res.json({ group: r.rows[0] });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/groups/:id/join  — join a group
app.post('/api/groups/:id/join', requireUser, async (req, res) => {
  const groupId = Number(req.params.id);
  const userId = req.user.id;
  try {
    const group = await query('SELECT id, is_private FROM groups WHERE id=$1', [groupId]);
    if (!group.rows.length) return res.status(404).json({ error: 'Group not found' });
    if (group.rows[0].is_private) return res.status(403).json({ error: 'This group is private' });
    await query(
      'INSERT INTO group_members (group_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [groupId, userId, 'member']
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/groups/:id/leave  — leave a group
app.delete('/api/groups/:id/leave', requireUser, async (req, res) => {
  const groupId = Number(req.params.id);
  const userId = req.user.id;
  try {
    await query('DELETE FROM group_members WHERE group_id=$1 AND user_id=$2', [groupId, userId]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// DELETE /api/groups/:id  — delete group (admin only)
app.delete('/api/groups/:id', requireUser, async (req, res) => {
  const groupId = Number(req.params.id);
  const userId = req.user.id;
  try {
    const member = await query(
      'SELECT role FROM group_members WHERE group_id=$1 AND user_id=$2',
      [groupId, userId]
    );
    if (!member.rows.length || member.rows[0].role !== 'admin') {
      return res.status(403).json({ error: 'Only group admins can delete this group' });
    }
    await query('DELETE FROM groups WHERE id=$1', [groupId]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/users/:userId/groups  — groups a user belongs to
app.get('/api/users/:userId/groups', requireAuth, async (req, res) => {
  const userId = Number(req.params.userId);
  if (!ownsUser(req, userId)) return res.status(403).json(FORBIDDEN);
  try {
    const r = await query(
      `SELECT g.id, g.name, g.sport_type, g.city, g.cover_emoji, g.is_private, gm.role,
              COUNT(gm2.id)::int AS member_count
         FROM group_members gm
         JOIN groups g ON g.id = gm.group_id
         LEFT JOIN group_members gm2 ON gm2.group_id = g.id
        WHERE gm.user_id = $1
        GROUP BY g.id, gm.role
        ORDER BY gm.joined_at DESC`,
      [userId]
    );
    res.json({ groups: r.rows });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// FOLLOWS
// =====================

// POST /api/users/:id/follow
app.post('/api/users/:id/follow', requireUser, async (req, res) => {
  const followingId = Number(req.params.id);
  const followerId = req.user.id;
  if (!Number.isInteger(followingId) || followingId < 1 || followingId > 2147483647) return res.status(400).json({ error: 'Invalid user id' });
  if (followerId === followingId) return res.status(400).json({ error: 'Cannot follow yourself' });
  try {
    const ins = await query(
      `INSERT INTO user_follows (follower_id, following_id)
       SELECT $1, id FROM users WHERE id=$2
       ON CONFLICT DO NOTHING RETURNING id`,
      [followerId, followingId]
    );
    const exists = ins.rows.length || (await query('SELECT 1 FROM users WHERE id=$1', [followingId])).rows.length;
    if (!exists) return res.status(404).json({ error: 'User not found' });
    if (!ins.rows.length) return res.json({ ok: true }); // already following: no second notification
    const follower = await query('SELECT name FROM users WHERE id=$1', [followerId]);
    await createNotification({
      recipientType: 'user', recipientId: followingId,
      type: 'follow', title: `${follower.rows[0]?.name || 'Someone'} is now following you`,
      body: 'Someone new is following your activity.',
    });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// DELETE /api/users/:id/follow
app.delete('/api/users/:id/follow', requireUser, async (req, res) => {
  const followingId = Number(req.params.id);
  const followerId = req.user.id;
  if (!Number.isInteger(followingId) || followingId < 1 || followingId > 2147483647) return res.status(400).json({ error: 'Invalid user id' });
  try {
    await query('DELETE FROM user_follows WHERE follower_id=$1 AND following_id=$2', [followerId, followingId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// GET /api/users/:id/following — who this user follows
app.get('/api/users/:id/following', requireAuth, async (req, res) => {
  const userId = Number(req.params.id);
  if (!ownsUser(req, userId)) return res.status(403).json(FORBIDDEN);
  try {
    const r = await query(
      `SELECT u.id, u.name FROM user_follows uf
         JOIN users u ON u.id = uf.following_id
        WHERE uf.follower_id=$1 ORDER BY uf.created_at DESC`,
      [userId]
    );
    res.json({ following: r.rows });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// GET /api/users/:id/followers
app.get('/api/users/:id/followers', requireAuth, async (req, res) => {
  const userId = Number(req.params.id);
  if (!ownsUser(req, userId)) return res.status(403).json(FORBIDDEN);
  try {
    const r = await query(
      `SELECT u.id, u.name FROM user_follows uf
         JOIN users u ON u.id = uf.follower_id
        WHERE uf.following_id=$1 ORDER BY uf.created_at DESC`,
      [userId]
    );
    res.json({ followers: r.rows });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// GET /api/users/:id/feed  — activity feed from people you follow
app.get('/api/users/:id/feed', requireAuth, async (req, res) => {
  const userId = Number(req.params.id);
  if (!ownsUser(req, userId)) return res.status(403).json(FORBIDDEN);
  try {
    // Bookings (only if user has made bookings public) + group joins from followed users
    const r = await query(
      `SELECT 'booking' AS type, u.id AS user_id, u.name AS user_name,
              c.name AS subject, s.name AS detail, b.timestamp AS created_at
         FROM user_follows uf
         JOIN users u ON u.id = uf.following_id
         JOIN bookings b ON b.user_id = u.id
         JOIN classes c ON c.id = b.class_id
         JOIN studios s ON s.id = c.studio_id
        WHERE uf.follower_id=$1
          AND u.public_fields LIKE '%bookings%'
       UNION ALL
       SELECT 'joined_group' AS type, u.id, u.name,
              g.name AS subject, g.sport_type AS detail, gm.joined_at AS created_at
         FROM user_follows uf
         JOIN users u ON u.id = uf.following_id
         JOIN group_members gm ON gm.user_id = u.id
         JOIN groups g ON g.id = gm.group_id
        WHERE uf.follower_id=$1
       ORDER BY created_at DESC LIMIT 30`,
      [userId]
    );
    res.json({ feed: r.rows });
  } catch (e) {
    console.error('feed error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// DIRECT MESSAGES
// =====================

// GET /api/messages/inbox  — list conversations
app.get('/api/messages/inbox', requireAuth, async (req, res) => {
  const { id, role } = req.user;
  const myType = role === 'studio' ? 'studio' : 'user';
  try {
    // Get latest message per conversation partner
    const r = await query(
      `SELECT DISTINCT ON (partner_type, partner_id)
              dm.id, dm.content, dm.read, dm.created_at,
              dm.sender_type, dm.sender_id,
              dm.recipient_type, dm.recipient_id,
              CASE WHEN dm.sender_type=$1 AND dm.sender_id=$2
                   THEN dm.recipient_type ELSE dm.sender_type END AS partner_type,
              CASE WHEN dm.sender_type=$1 AND dm.sender_id=$2
                   THEN dm.recipient_id ELSE dm.sender_id END AS partner_id
         FROM direct_messages dm
        WHERE (dm.sender_type=$1 AND dm.sender_id=$2)
           OR (dm.recipient_type=$1 AND dm.recipient_id=$2)
        ORDER BY partner_type, partner_id, dm.created_at DESC`,
      [myType, id]
    );

    // Enrich with partner names
    const enriched = await Promise.all(r.rows.map(async row => {
      let partnerName = 'Unknown';
      try {
        if (row.partner_type === 'user') {
          const u = await query('SELECT name FROM users WHERE id=$1', [row.partner_id]);
          partnerName = u.rows[0]?.name;
        } else {
          const s = await query('SELECT name FROM studios WHERE id=$1', [row.partner_id]);
          partnerName = s.rows[0]?.name;
        }
      } catch { /* ignore */ }
      return { ...row, partner_name: partnerName };
    }));

    // Unread count
    const unread = await query(
      `SELECT COUNT(*)::int AS count FROM direct_messages
        WHERE recipient_type=$1 AND recipient_id=$2 AND read=FALSE`,
      [myType, id]
    );

    res.json({ conversations: enriched, unread: unread.rows[0].count });
  } catch (e) {
    console.error('inbox error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/messages/:type/:partnerId  — conversation thread
app.get('/api/messages/:type/:partnerId', requireAuth, async (req, res) => {
  const { id, role } = req.user;
  const myType = role === 'studio' ? 'studio' : 'user';
  const partnerType = req.params.type;
  const partnerId = Number(req.params.partnerId);
  try {
    const r = await query(
      `SELECT * FROM direct_messages
        WHERE (sender_type=$1 AND sender_id=$2 AND recipient_type=$3 AND recipient_id=$4)
           OR (sender_type=$3 AND sender_id=$4 AND recipient_type=$1 AND recipient_id=$2)
        ORDER BY created_at ASC`,
      [myType, id, partnerType, partnerId]
    );
    // Mark received messages as read
    await query(
      `UPDATE direct_messages SET read=TRUE
        WHERE recipient_type=$1 AND recipient_id=$2
          AND sender_type=$3 AND sender_id=$4 AND read=FALSE`,
      [myType, id, partnerType, partnerId]
    );
    res.json({ messages: r.rows });
  } catch (e) { res.status(500).json({ error: 'Server error' }); }
});

// POST /api/messages/:type/:recipientId  — send a DM
app.post('/api/messages/:type/:recipientId', requireAuth, async (req, res) => {
  const { id, role } = req.user;
  const myType = role === 'studio' ? 'studio' : 'user';
  const recipientType = req.params.type;
  const recipientId = Number(req.params.recipientId);
  const { content } = req.body || {};
  if (!content || !content.trim()) return res.status(400).json({ error: 'Message content required' });
  try {
    const r = await query(
      `INSERT INTO direct_messages (sender_type, sender_id, recipient_type, recipient_id, content)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [myType, id, recipientType, recipientId, content.trim()]
    );

    // Get sender name for notification
    const senderRes = myType === 'user'
      ? await query('SELECT name FROM users WHERE id=$1', [id])
      : await query('SELECT name FROM studios WHERE id=$1', [id]);
    const senderName = senderRes.rows[0]?.name || 'Someone';

    // Notify recipient
    await createNotification({
      recipientType,
      recipientId,
      type: 'dm',
      title: `Message from ${senderName}`,
      body: content.trim().length > 80 ? content.trim().slice(0, 80) + '…' : content.trim(),
    });

    res.status(201).json({ message: r.rows[0] });
  } catch (e) {
    console.error('send DM error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// GROUP BROADCAST MESSAGE
// =====================

// POST /api/groups/:id/broadcast  — admin sends message to all members
app.post('/api/groups/:id/broadcast', requireUser, async (req, res) => {
  const groupId = Number(req.params.id);
  const userId = req.user.id;
  const { content } = req.body || {};
  if (!content || !content.trim()) return res.status(400).json({ error: 'Message content required' });
  try {
    const member = await query(
      'SELECT role FROM group_members WHERE group_id=$1 AND user_id=$2',
      [groupId, userId]
    );
    if (!member.rows.length || member.rows[0].role !== 'admin') {
      return res.status(403).json({ error: 'Only group admins can broadcast messages' });
    }

    const groupRes = await query('SELECT name FROM groups WHERE id=$1', [groupId]);
    const groupName = groupRes.rows[0]?.name || 'your group';
    const senderRes = await query('SELECT name, email FROM users WHERE id=$1', [userId]);
    const senderName = senderRes.rows[0]?.name;
    const preview = content.trim().length > 80 ? content.trim().slice(0, 80) + '…' : content.trim();

    // Notify + email all members except sender
    const members = await query(
      `SELECT u.id, u.name, u.email FROM group_members gm
         JOIN users u ON u.id = gm.user_id
        WHERE gm.group_id=$1 AND gm.user_id!=$2`,
      [groupId, userId]
    );

    await Promise.all(members.rows.map(async m => {
      await createNotification({
        recipientType: 'user', recipientId: m.id,
        type: 'broadcast',
        title: `📢 Message from ${groupName}`,
        body: preview,
      });
      await sendEmail({
        to: m.email,
        subject: oneLine(`Message from ${groupName}`),
        html: `
          <div style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">
            <h2 style="color:${BRAND.accent}">📢 Message from ${esc(groupName)}</h2>
            <p><strong>${esc(senderName)}</strong> sent a message to the group:</p>
            <div style="background:${BRAND.soft};border-radius:12px;padding:16px;margin:16px 0">
              <p style="white-space:pre-wrap;margin:0">${esc(content.trim())}</p>
            </div>
            <hr style="border:none;border-top:1px solid #eee;margin:24px 0">
            <p style="color:#aaa;font-size:12px">FitFlex — your fitness marketplace</p>
          </div>`,
      });
    }));

    res.json({ ok: true, sent: members.rows.length });
  } catch (e) {
    console.error('broadcast error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// ADMIN ENDPOINTS
// =====================

// =====================
// BLOG
// =====================

// Sitemap
app.get('/sitemap.xml', async (req, res) => {
  const siteUrl = (process.env.FRONTEND_URL || 'https://fitflex.nadavhardof.com').replace(/\/$/, '');
  try {
    const r = await query(
      `SELECT slug, lang, published_at, updated_at FROM blog_posts WHERE status='published' ORDER BY published_at DESC`
    );
    const staticPages = [
      { path: '', priority: '1.0' },
      { path: 'blog', priority: '0.8' },
      { path: 'studios', priority: '0.8' },
      { path: 'pricing', priority: '0.8' },
      { path: 'groups', priority: '0.8' },
    ];
    const staticUrls = staticPages.map(({ path, priority }) => `
  <url>
    <loc>${siteUrl}${path ? '/' + path : ''}</loc>
    <changefreq>weekly</changefreq>
    <priority>${priority}</priority>
  </url>`).join('');

    const blogUrls = r.rows.map(post => `
  <url>
    <loc>${siteUrl}${post.lang === 'he' ? '/he' : ''}/blog/${post.slug}</loc>
    <lastmod>${new Date(post.updated_at || post.published_at).toISOString().split('T')[0]}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.7</priority>
  </url>`).join('');

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${staticUrls}
${blogUrls}
</urlset>`;
    res.setHeader('Content-Type', 'application/xml');
    res.send(xml);
  } catch (e) {
    res.status(500).send('Error generating sitemap');
  }
});

// Posts in English and Hebrew, linked to translations and studios (blog.js).
const blog = registerBlog(app, { query, requireAdmin, requireAuth, writeLimiter });
const blogReady = blog.ready.catch(e => console.error('[blog] table init error:', e.message));

function requireAdmin(req, res, next) {
  const secret = process.env.ADMIN_SECRET;
  if (!secret || req.headers['x-admin-secret'] !== secret) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  next();
}

app.get('/api/admin/stats', requireAdmin, async (req, res) => {
  try {
    const [users, studios, classes, bookings] = await Promise.all([
      query('SELECT COUNT(*)::int AS count FROM users'),
      query('SELECT COUNT(*)::int AS count FROM studios'),
      query('SELECT COUNT(*)::int AS count FROM classes'),
      query('SELECT COUNT(*)::int AS count FROM bookings'),
    ]);
    res.json({
      users: users.rows[0].count,
      studios: studios.rows[0].count,
      classes: classes.rows[0].count,
      bookings: bookings.rows[0].count,
    });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    const r = await query(
      `SELECT u.id, u.name, u.email, u.credits,
              COUNT(b.id)::int AS booking_count
         FROM users u
         LEFT JOIN bookings b ON b.user_id=u.id
        GROUP BY u.id ORDER BY u.id DESC`
    );
    res.json({ users: r.rows });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/admin/studios', requireAdmin, async (req, res) => {
  try {
    const r = await query(
      'SELECT id, name, email, city, location, verified FROM studios ORDER BY id DESC'
    );
    res.json({ studios: r.rows });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/admin/bookings', requireAdmin, async (req, res) => {
  try {
    const r = await query(
      `SELECT b.id, b.payment_status, b.timestamp,
              u.name AS user_name, u.email AS user_email,
              c.name AS class_name, c.datetime,
              s.name AS studio_name
         FROM bookings b
         JOIN users u ON u.id=b.user_id
         JOIN classes c ON c.id=b.class_id
         JOIN studios s ON s.id=c.studio_id
        ORDER BY b.timestamp DESC`
    );
    res.json({ bookings: r.rows });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  try {
    const r = await query('DELETE FROM users WHERE id=$1 RETURNING id', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'User not found' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/admin/studios/:id', requireAdmin, async (req, res) => {
  try {
    const r = await query('DELETE FROM studios WHERE id=$1 RETURNING id', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Studio not found' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

app.patch('/api/admin/studios/:id/verify', requireAdmin, async (req, res) => {
  const { verified } = req.body || {};
  try {
    const r = await query(
      'UPDATE studios SET verified=$1 WHERE id=$2 RETURNING id,name,verified',
      [!!verified, req.params.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Studio not found' });
    res.json({ studio: r.rows[0] });
  } catch (e) {
    res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// PASSWORD RESET
// =====================

app.post('/auth/request-password-reset', resetLimiter, async (req, res) => {
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ error: 'Email required' });
  const normalizedEmail = email.trim().toLowerCase();
  try {
    // Check studios first, then users
    const studioRes = await query('SELECT id, name FROM studios WHERE lower(email)=$1', [normalizedEmail]);
    if (studioRes.rows.length > 0) {
      const studio = studioRes.rows[0];
      const token = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      const expires = new Date(Date.now() + 1000 * 60 * 30);
      await query(
        'INSERT INTO password_resets (studio_id, token_hash, expires_at) VALUES ($1,$2,$3)',
        [studio.id, tokenHash, expires]
      );
      const resetLink = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/reset?token=${token}&type=studio`;
      const html = `
        <div style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">
          <h2 style="color:${BRAND.accent}">Reset your password</h2>
          <p>Hi ${esc(studio.name)}, click below to reset your FitFlex studio password. Expires in 30 minutes.</p>
          <a href="${resetLink}" style="display:inline-block;background:${BRAND.accent};color:#fff;padding:12px 24px;border-radius:999px;text-decoration:none;font-weight:600;margin:16px 0">Reset Password</a>
          <hr style="border:none;border-top:1px solid #eee;margin:24px 0">
          <p style="color:#aaa;font-size:12px">FitFlex — your fitness marketplace</p>
        </div>`;
      await sendEmail({ to: email, subject: 'Reset your FitFlex studio password', html });
      const resp = { message: 'If the email exists, a reset link has been sent.' };
      if (!resend && !isProd) resp.devResetLink = resetLink;
      return res.json(resp);
    }

    const user = await query('SELECT id, name FROM users WHERE lower(email)=$1', [normalizedEmail]);
    if (user.rows.length > 0) {
      const userId = user.rows[0].id;
      const userName = user.rows[0].name;
      const token = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      const expires = new Date(Date.now() + 1000 * 60 * 30); // 30 min

      await query(
        'INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES ($1,$2,$3)',
        [userId, tokenHash, expires]
      );

      const resetLink = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/reset?token=${token}`;

      // Send reset email
      const html = `
        <div style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">
          <h2 style="color:${BRAND.accent}">Reset your password</h2>
          <p>Hi ${esc(userName)}, we received a request to reset your FitFlex password.</p>
          <p>Click the button below to set a new password. This link expires in 30 minutes.</p>
          <a href="${resetLink}" style="display:inline-block;background:${BRAND.accent};color:#fff;padding:12px 24px;border-radius:999px;text-decoration:none;font-weight:600;margin:16px 0">
            Reset Password
          </a>
          <p style="color:#888;font-size:13px">If you didn't request this, you can safely ignore this email.</p>
          <hr style="border:none;border-top:1px solid #eee;margin:24px 0">
          <p style="color:#aaa;font-size:12px">FitFlex — your fitness marketplace</p>
        </div>`;

      await sendEmail({ to: email, subject: 'Reset your FitFlex password', html });

      // In dev (no email configured), expose the link in the response
      const resp = { message: 'If the email exists, a reset link has been sent.' };
      if (!resend && !isProd) resp.devResetLink = resetLink;
      return res.json(resp);
    }
    return res.json({ message: 'If the email exists, a reset link has been sent.' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Server error' });
  }
});

app.post('/auth/reset-password', resetLimiter, async (req, res) => {
  const { token, newPassword } = req.body || {};
  if (!token || !newPassword) return res.status(400).json({ error: 'Token and newPassword required' });
  if (!isValidPassword(newPassword)) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  try {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const found = await query(
      `SELECT pr.user_id, pr.studio_id FROM password_resets pr
       WHERE pr.token_hash=$1 AND pr.expires_at > NOW()
       ORDER BY pr.id DESC LIMIT 1`,
      [tokenHash]
    );
    if (found.rows.length === 0) return res.status(400).json({ error: 'Invalid or expired token' });
    const { user_id: userId, studio_id: studioId } = found.rows[0];
    const hashed = await bcrypt.hash(newPassword, 10);
    if (studioId) {
      await query('UPDATE studios SET password=$1 WHERE id=$2', [hashed, studioId]);
      await query('DELETE FROM password_resets WHERE studio_id=$1', [studioId]);
    } else {
      await query('UPDATE users SET password=$1 WHERE id=$2', [hashed, userId]);
      await query('DELETE FROM password_resets WHERE user_id=$1', [userId]);
    }
    return res.json({ message: 'Password reset successful' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// =====================
// 24H CLASS REMINDER CRON
// =====================

async function sendEventReminders() {
  try {
    // Recording the reminder and selecting it is one statement: each member is reminded once.
    const r = await query(
      `WITH due AS (
         INSERT INTO event_reminders_sent (event_id, user_id)
         SELECT ge.id, gm.user_id
           FROM group_events ge
           JOIN group_members gm ON gm.group_id = ge.group_id
           JOIN users u ON u.id = gm.user_id
          WHERE ge.datetime > NOW() + INTERVAL '1 hour' AND ge.datetime <= NOW() + INTERVAL '25 hours'
            AND COALESCE((u.email_prefs->>'reminders')::boolean, true)
         ON CONFLICT DO NOTHING
         RETURNING event_id, user_id)
       SELECT ge.id, ge.title, ge.datetime, ge.location, g.name AS group_name,
              u.name AS user_name, u.email AS user_email
         FROM due
         JOIN group_events ge ON ge.id = due.event_id
         JOIN groups g ON g.id = ge.group_id
         JOIN users u ON u.id = due.user_id`,
      []
    );
    if (!r.rows.length) return 0;
    console.log(`[cron] Sending 24h event reminders for ${r.rows.length} attendee(s)`);
    await Promise.all(r.rows.map(row => {
      const friendlyDate = new Date(row.datetime).toLocaleDateString('en-US', { timeZone: ISRAEL_TZ, weekday: 'long', month: 'long', day: 'numeric' });
      const friendlyTime = new Date(row.datetime).toLocaleTimeString('en-US', { timeZone: ISRAEL_TZ, hour: '2-digit', minute: '2-digit' });
      const html = `
        <div style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">
          <h2 style="color:${BRAND.accent}">Event reminder ⏰</h2>
          <p>Hi ${esc(row.user_name)}, your group event is tomorrow!</p>
          <div style="background:${BRAND.soft};border-radius:12px;padding:16px;margin:16px 0">
            <p style="margin:0 0 6px"><strong>${esc(row.title)}</strong></p>
            <p style="margin:0 0 4px;color:#555">👥 ${esc(row.group_name)}</p>
            <p style="margin:0 0 4px;color:#555">📅 ${friendlyDate}</p>
            <p style="margin:0 0 4px;color:#555">🕐 ${friendlyTime}</p>
            ${row.location ? `<p style="margin:0;color:#555">📍 ${esc(row.location)}</p>` : ''}
          </div>
          <hr style="border:none;border-top:1px solid #eee;margin:24px 0">
          <p style="color:#aaa;font-size:12px">FitFlex — your fitness marketplace</p>
        </div>`;
      return sendEmail({ to: row.user_email, subject: oneLine(`Reminder: ${row.title} is tomorrow`), html });
    }));
    return r.rows.length;
  } catch (e) {
    console.error('[cron] Event reminder error:', e);
  }
}

async function sendClassReminders() {
  try {
    // Each booking is claimed (reminder_sent_at set) in the statement that selects it, so it is
    // reminded once, also across restarts. 1–25 h ahead, for bookings made 12 h or more before.
    const r = await query(
      `UPDATE bookings b SET reminder_sent_at = now()
         FROM classes c, studios s, users u
        WHERE c.id = b.class_id AND s.id = c.studio_id AND u.id = b.user_id
          AND b.reminder_sent_at IS NULL
          AND c.datetime > NOW() + INTERVAL '1 hour' AND c.datetime <= NOW() + INTERVAL '25 hours'
          AND COALESCE(b.timestamp, NOW() - INTERVAL '1 day') <= c.datetime - INTERVAL '12 hours'
          AND COALESCE((u.email_prefs->>'reminders')::boolean, true)
      RETURNING c.id, c.name AS class_name, c.datetime, s.name AS studio_name, s.location,
                u.name AS user_name, u.email AS user_email`,
      []
    );
    if (!r.rows.length) return 0;
    console.log(`[cron] Sending 24h reminders for ${r.rows.length} booking(s)`);
    await Promise.all(r.rows.map(row => {
      const friendlyDate = new Date(row.datetime).toLocaleDateString('en-US', { timeZone: ISRAEL_TZ,
        weekday: 'long', month: 'long', day: 'numeric'
      });
      const friendlyTime = new Date(row.datetime).toLocaleTimeString('en-US', { timeZone: ISRAEL_TZ,
        hour: '2-digit', minute: '2-digit'
      });
      const html = `
        <div style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a">
          <h2 style="color:${BRAND.accent}">Class reminder ⏰</h2>
          <p>Hi ${esc(row.user_name)}, your class is tomorrow!</p>
          <div style="background:${BRAND.soft};border-radius:12px;padding:16px;margin:16px 0">
            <p style="margin:0 0 6px"><strong>${esc(row.class_name)}</strong></p>
            <p style="margin:0 0 4px;color:#555">📍 ${esc(row.studio_name)}${row.location ? ' · ' + esc(row.location) : ''}</p>
            <p style="margin:0 0 4px;color:#555">📅 ${friendlyDate}</p>
            <p style="margin:0;color:#555">🕐 ${friendlyTime}</p>
          </div>
          <p style="color:#888;font-size:13px">See you there! If you can no longer make it, please cancel from your dashboard so others can take your spot.</p>
          <hr style="border:none;border-top:1px solid #eee;margin:24px 0">
          <p style="color:#aaa;font-size:12px">FitFlex — your fitness marketplace</p>
        </div>`;
      return sendEmail({
        to: row.user_email,
        subject: oneLine(`Reminder: ${row.class_name} is tomorrow`),
        html,
      });
    }));
    return r.rows.length;
  } catch (e) {
    console.error('[cron] Reminder error:', e);
  }
}

// Run every hour at :00
// (skipped when server.js is require()d by the test suite)
if (require.main === module) {
  cron.schedule('0 * * * *', async () => {
    await sendClassReminders();
    await sendEventReminders();
    await studioProfile.sendAppointmentReminders()
      .catch(e => console.error('[cron] Appointment reminder error:', e.message));
  });
}

// ---- Workout plan parser ----
const ExcelJS = require('exceljs');

const planUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    const ok = /\.(xlsx|xls|csv)$/i.test(file.originalname) ||
      file.mimetype === 'text/csv' ||
      file.mimetype.includes('spreadsheet') ||
      file.mimetype.includes('excel');
    ok ? cb(null, true) : cb(new Error('Only Excel or CSV files are allowed'));
  },
});

function resolveColor(color) {
  if (!color) return null;
  if (color.argb && color.argb !== 'FF000000' && color.argb !== '00000000' && color.argb !== 'FFFFFFFF')
    return '#' + color.argb.slice(2); // strip alpha
  return null;
}

app.post('/api/workout-plan/parse', requireAuth, planUpload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  try {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(req.file.buffer);

    const sheets = [];
    wb.eachSheet(ws => {
      const rows = [];
      let maxCols = 0;
      ws.eachRow({ includeEmpty: false }, (row) => {
        const cells = [];
        let hasContent = false;
        row.eachCell({ includeEmpty: true }, (cell, colIdx) => {
          const val = cell.type === ExcelJS.ValueType.Formula
            ? cell.result
            : cell.value;
          const text = val === null || val === undefined ? '' : String(val);
          const bg = resolveColor(cell.fill?.fgColor);
          const fg = resolveColor(cell.font?.color);
          const bold = cell.font?.bold || false;
          // fill any gap with empty cells
          while (cells.length < colIdx - 1) cells.push({ v: '', bg: null, fg: null, bold: false });
          cells.push({ v: text, bg, fg, bold });
          if (text.trim()) hasContent = true;
          if (colIdx > maxCols) maxCols = colIdx;
        });
        if (hasContent) rows.push(cells);
      });
      // Ensure every row has the same length
      rows.forEach(r => { while (r.length < maxCols) r.push({ v: '', bg: null, fg: null, bold: false }); });
      sheets.push({ name: ws.name, rows });
    });

    res.json({ sheets });
  } catch (e) {
    res.status(400).json({ error: 'Could not parse file: ' + e.message });
  }
});

// ---- Workout Plan Export ----
app.post('/api/workout-plan/export', requireAuth, async (req, res) => {
  const { sheets, fileName } = req.body;
  if (!sheets || !Array.isArray(sheets)) return res.status(400).json({ error: 'Missing sheets data' });
  try {
    const wb = new ExcelJS.Workbook();
    sheets.forEach(sheet => {
      const ws = wb.addWorksheet(sheet.name || 'Sheet');
      (sheet.rows || []).forEach((row, ri) => {
        const wsRow = ws.getRow(ri + 1);
        (row || []).forEach((cell, ci) => {
          const wsCell = wsRow.getCell(ci + 1);
          wsCell.value = cell?.v || null;
          if (cell?.bg) {
            wsCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + cell.bg.replace('#', '') } };
          }
          const font = {};
          if (cell?.fg) font.color = { argb: 'FF' + cell.fg.replace('#', '') };
          if (cell?.bold) font.bold = true;
          if (Object.keys(font).length) wsCell.font = font;
        });
        wsRow.commit();
      });
    });
    const safe = (fileName || 'training-plan').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.xlsx$/i, '');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${safe}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (e) {
    res.status(500).json({ error: 'Export failed: ' + e.message });
  }
});

// ---- Running (routes, runs, weekly mileage) — see running.js ----
const runningReady = registerRunning(app, { query, withTransaction, notify: createNotification, requireAuth, FORBIDDEN });
// ---- Garmin (Personal API now, business program later) + FIT/GPX import — see garmin/ ----
// Routes register synchronously; ingest only runs on requests, after both migrations have settled.
const garminReady = Promise.all([
  runningReady,
  registerGarmin(app, { query, withTransaction, requireAuth, FORBIDDEN, startCron: require.main === module }),
]);

// ---- Home page race board — see race.js ----
const raceReady = registerRace(app, { query, requireUser, secret: JWT_SECRET });

// ---- Start ----
// Exported for tests; only listen when run directly (`node server.js`).
module.exports = { app, pool, schemaReady, runningReady, garminReady, raceReady, studioReady, studioProfile, blogReady, esc, sendClassReminders, sendEventReminders };
if (require.main === module) app.listen(port, '0.0.0.0', () => {
  console.log(`FitFlex backend running on http://0.0.0.0:${port}`);
  console.log(resend
    ? `[email] Resend active — sending as ${FROM_EMAIL}`
    : '[email] No RESEND_API_KEY — emails will be logged to console only');
  console.log(twilioClient
    ? `[whatsapp] Twilio active — sending from ${TWILIO_WHATSAPP_FROM}`
    : '[whatsapp] No TWILIO_ACCOUNT_SID/AUTH_TOKEN — WhatsApp messages disabled');
  if (!isProd) console.log('[auth] Running in development mode — cookies use SameSite=Lax');
});
