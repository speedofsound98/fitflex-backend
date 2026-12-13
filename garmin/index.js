// garmin/index.js — registerGarmin(app, deps): Garmin connections + sync, file import, GPX export.
//
// Mounted from server.js (by A1) the same way as running.js:
//   const garminReady = registerGarmin(app, { query, requireAuth, FORBIDDEN, startCron: require.main === module });
//
// Routes
//   POST   /api/running/import                     FIT/GPX/TCX/zip upload — every member, no Garmin account needed
//   POST   /api/running/import/batch               ≤ 50 FIT/GPX/TCX files (browser-unzipped exports)
//   GET    /api/running/routes/:id/export.gpx      route → GPX (import into Garmin Connect → Courses)
//   GET    /api/garmin/status                      { providers: [{ kind, connected, capabilities, ... }] }
//   POST   /api/garmin/personal/connect            { apiKey, expiresAt } — allow-listed users only
//   DELETE /api/garmin/personal/connect
//   POST   /api/garmin/sync                        { provider? } — any connected pull provider, 6/hour/user
//   POST   /api/garmin/business/authorize          only when GARMIN_BUSINESS_ENABLED=true
//   POST   /api/garmin/business/callback           〃 { code, state } from the frontend callback page
//   DELETE /api/garmin/business/connect            〃
//   POST   /api/garmin/business/webhook            〃 (no user auth; Garmin-signed)
//
// Fail-closed rules: a provider that is off, or a personal-API user not on the allow-list, gets 404.
// Any provider on but GARMIN_ENC_KEY missing/invalid → every /api/garmin route returns 503.

const express = require('express');
const multer = require('multer');
const path = require('path');
const { rateLimit } = require('express-rate-limit');

const { loadKeyring, makeCipher, createStore, CryptoUnavailable, DecryptError } = require('./store');
const { createParser, walkZip, FileError } = require('./fit');
const { validTz } = require('../running')._test;
const { ingestActivities } = require('./ingest');
const { createSync } = require('./sync');
const { createPersonalProvider } = require('./providers/personal');
const { createBusinessProvider } = require('./providers/business');
const { createOAuth } = require('./providers/oauth');
const { NotImplemented, ProviderError, assertProvider } = require('./providers/common');

const UPLOAD_MAX = 10 * 1024 * 1024;
const IMPORT_MAX_ACTIVITIES = 5000;
const TRACK_EXTS = ['.fit', '.gpx', '.tcx'];
const UPLOAD_EXTS = [...TRACK_EXTS, '.zip'];
const BATCH_MAX_FILES = 50;
const MULTIPART_OVERHEAD = 64 * 1024; // headers/boundaries for up to 50 parts + the tz field
const DRAIN_MAX = 32 * 1024 * 1024;

const flag = (v) => String(v || '').trim().toLowerCase() === 'true';
function idList(v) {
  return new Set(String(v || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0));
}

function xmlEscape(s) {
  return String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]))
    // eslint-disable-next-line no-control-regex -- strip control chars that are invalid in XML 1.0
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}

function routeToGpx(route) {
  const pts = (Array.isArray(route.geometry) ? route.geometry : [])
    .map(([lat, lng]) => `      <trkpt lat="${Number(lat).toFixed(6)}" lon="${Number(lng).toFixed(6)}"/>`)
    .join('\n');
  const name = xmlEscape(route.name);
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="FitFlex" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${name}</name></metadata>
  <trk>
    <name>${name}</name>
    <type>running</type>
    <trkseg>
${pts}
    </trkseg>
  </trk>
</gpx>
`;
}

function registerGarmin(app, deps) {
  const {
    query, withTransaction, requireAuth, FORBIDDEN,
    env = process.env, fetch = globalThis.fetch, sleep, now = () => Date.now(),
    logger = console, startCron = false, cron = require('node-cron'),
    providers: providerOverrides = {},
    importDeadlineMs = 60 * 1000, // whole-request parse budget; remaining files are skipped, not lost
  } = deps;

  const personalOn = flag(env.GARMIN_PERSONAL_ENABLED);
  const businessOn = flag(env.GARMIN_BUSINESS_ENABLED);
  const allowList = idList(env.GARMIN_PERSONAL_ALLOWED_USER_IDS);
  const keyring = loadKeyring(env);
  const cipher = makeCipher(keyring);
  const anyOn = personalOn || businessOn;
  if (anyOn && !keyring) logger.error('[garmin] GARMIN_ENC_KEY is missing or invalid — Garmin routes are disabled (503)');

  const store = createStore({ query, cipher });
  if (typeof withTransaction !== 'function') throw new Error('registerGarmin needs withTransaction (ingest locks per user)');
  const db = { query, withTransaction };
  const sync = createSync({ db, store, now, logger });
  const oauth = createOAuth({ store });

  const providers = {};
  if (personalOn) providers.personal = assertProvider(providerOverrides.personal || createPersonalProvider({ store, fetch, sleep, now }));
  if (businessOn) providers.business = assertProvider(providerOverrides.business || createBusinessProvider({ env }));

  // Personal API is for the owner's account only (Garmin ToS) — enforced here, in sync and in cron.
  const providerVisible = (kind, userId) =>
    !!providers[kind] && (kind !== 'personal' || allowList.has(userId));

  // ---------- middleware ----------

  function requireMember(req, res, next) {
    if (req.user?.role !== 'user') return res.status(403).json(FORBIDDEN);
    next();
  }
  const guard = [requireAuth, requireMember];

  const needKey = (req, res, next) => (keyring ? next() : res.status(503).json({ error: 'Garmin is temporarily unavailable' }));
  const notFound = (res) => res.status(404).json({ error: 'Not found' });
  const gate = (kind) => (req, res, next) => (providerVisible(kind, req.user.id) ? next() : notFound(res));

  function sendError(res, e) {
    if (e instanceof NotImplemented) return res.status(501).json({ error: 'This is not available yet' });
    if (e instanceof CryptoUnavailable) return res.status(503).json({ error: 'Garmin is temporarily unavailable' });
    if (e instanceof DecryptError) return res.status(409).json({ error: 'Please reconnect your Garmin account' });
    if (e instanceof ProviderError) {
      const status = e.code === 'KEY_REJECTED' || e.code === 'KEY_EXPIRED' ? 400 : e.code === 'RATE_LIMITED' ? 429 : 502;
      return res.status(status).json({ error: e.message, code: e.code });
    }
    logger.error('[garmin] unexpected error');
    return res.status(500).json({ error: 'Server error' });
  }

  const byUser = (req) => `u:${req.user.id}`;
  const syncLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, limit: 6, keyGenerator: byUser,
    standardHeaders: true, legacyHeaders: false, validate: { keyGeneratorIpFallback: false },
    message: { error: 'You can sync at most 6 times an hour' },
  });
  const importLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, limit: 30, keyGenerator: byUser,
    standardHeaders: true, legacyHeaders: false, validate: { keyGeneratorIpFallback: false },
    message: { error: 'Too many imports. Try again in a few minutes.' },
  });
  // A whole-history export arrives as many ≤ 10 MB batches, so this one is roomier.
  const batchLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, limit: 300, keyGenerator: byUser,
    standardHeaders: true, legacyHeaders: false, validate: { keyGeneratorIpFallback: false },
    message: { error: 'Too many imports. Try again later.' },
  });

  // ---------- schema ----------
  const ready = store.ready.catch((e) => logger.error('[garmin] table init error:', e.code || 'unknown'));

  // ======================= FILE IMPORT (all members) =======================
  // Two endpoints, the same limits per request (≤ 10 MB in total, memory only, never on disk):
  //   POST /api/running/import        one file in "file": .fit/.gpx/.tcx or a .zip (walked server-side)
  //   POST /api/running/import/batch  ≤ 50 track files in "files" (.fit/.gpx/.tcx) — the browser
  //                                   unzips big Garmin exports itself and sends them in batches
  // Both take an optional "tz" field so default titles ("Morning Run") use the runner's local time.

  // multer has no total-size limit, so cap the whole body up front. Node stops reading at
  // Content-Length, so a lying header can't push more bytes through.
  function capBody(req, res, next) {
    const len = Number(req.headers['content-length']);
    // Node drops the connection if we answer before the body is read, and the browser then
    // reports a network error instead of our 413. So discard the body first (bounded), then answer.
    const refuse = (status, error) => {
      const send = () => { if (!res.headersSent) res.status(status).json({ error }); };
      if (!(len <= DRAIN_MAX)) { send(); return; }
      req.on('data', () => {});
      req.on('end', send);
      req.on('error', () => {});
      req.resume();
    };
    if (!Number.isFinite(len)) return refuse(411, 'Content-Length is required');
    if (len > UPLOAD_MAX + MULTIPART_OVERHEAD) return refuse(413, 'Uploads must be 10 MB or smaller in total');
    next();
  }

  const makeUpload = (exts, files) => multer({
    storage: multer.memoryStorage(), // never written to disk
    limits: { fileSize: UPLOAD_MAX, files, fields: 1, fieldSize: 100, parts: files + 1 },
    fileFilter(_req, file, cb) {
      const ext = path.extname(String(file.originalname || '')).toLowerCase();
      if (exts.includes(ext)) cb(null, true);
      else cb(new FileError('UNSUPPORTED', `Upload ${exts.join(', ')} files`));
    },
  });
  const uploadSingle = makeUpload(UPLOAD_EXTS, 1).single('file');
  const uploadBatch = makeUpload(TRACK_EXTS, BATCH_MAX_FILES).array('files', BATCH_MAX_FILES);

  const runUpload = (mw, tooMany) => (req, res, next) => mw(req, res, (err) => {
    if (!err) return next();
    if (err instanceof FileError) return res.status(400).json({ error: err.message });
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Files must be 10 MB or smaller' });
    return res.status(400).json({ error: tooMany });
  });

  // Parses files (one worker per request) and ingests what they contain.
  async function importFiles(userId, files, tz) {
    const parser = createParser();
    const found = [];
    const perFile = [];
    const deadline = now() + importDeadlineMs;
    let truncated = false;
    try {
      const take = async (name, buf) => {
        const entry = { name: String(name).split('/').pop().slice(0, 120), found: 0 };
        perFile.push(entry);
        if (now() > deadline) {
          truncated = true;
          entry.error = 'Skipped: this upload took too long. Upload the remaining files again.';
          return;
        }
        try {
          for (const a of await parser.parse(name, buf)) {
            if (found.length >= IMPORT_MAX_ACTIVITIES) break;
            found.push({ ...a, external_id: null, provider: 'file', raw_ref: null });
            entry.found++;
          }
        } catch (e) {
          entry.error = e instanceof FileError ? e.message : 'The file could not be read';
        }
      };
      for (const f of files) {
        if (f.zip) await walkZip(f.buf, take);
        else await take(f.name, f.buf);
      }
    } finally {
      parser.close().catch(() => {});
    }
    const r = await ingestActivities(db, userId, found, { tz });
    return {
      files: perFile.length,
      failed_files: perFile.filter((f) => f.error).length,
      found: found.length,
      truncated,
      inserted: r.inserted, upgraded: r.upgraded, duplicates: r.duplicates, skipped: r.skipped,
      distance_m: r.distance_m, ids: r.ids,
      results: perFile,
    };
  }

  function importError(res, e) {
    if (e instanceof FileError) {
      return res.status(e.code === 'ZIP_TOO_LARGE' || e.code === 'ZIP_TOO_MANY' ? 413 : 400).json({ error: e.message });
    }
    logger.error('[garmin] import failed');
    return res.status(500).json({ error: 'Server error' });
  }

  const tzOf = (req) => (typeof req.body?.tz === 'string' && validTz(req.body.tz) ? req.body.tz : null);

  app.post('/api/running/import', guard, importLimiter, capBody,
    runUpload(uploadSingle, 'Upload exactly one file in the "file" field'), async (req, res) => {
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
      const name = String(req.file.originalname || '');
      const zip = path.extname(name).toLowerCase() === '.zip';
      try {
        const out = await importFiles(req.user.id, [{ name, buf: req.file.buffer, zip }], tzOf(req));
        // A single bad track file is the request's error; inside a zip, bad files are skipped.
        if (!zip && out.results[0]?.error) return res.status(400).json({ error: out.results[0].error });
        res.json(out);
      } catch (e) {
        importError(res, e);
      }
    });

  app.post('/api/running/import/batch', guard, batchLimiter, capBody,
    runUpload(uploadBatch, `Upload 1 to ${BATCH_MAX_FILES} files in the "files" field`), async (req, res) => {
      const files = Array.isArray(req.files) ? req.files : [];
      if (!files.length) return res.status(400).json({ error: 'No files uploaded' });
      try {
        res.json(await importFiles(req.user.id, files.map((f) => ({ name: String(f.originalname || ''), buf: f.buffer })), tzOf(req)));
      } catch (e) {
        importError(res, e);
      }
    });

  // ======================= ROUTE → GPX (all members) =======================

  app.get('/api/running/routes/:id/export.gpx', guard, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0 || id >= 2 ** 31) return res.status(404).json({ error: 'Route not found' });
    try {
      const r = await query(`SELECT id, name, geometry FROM run_routes WHERE id=$1 AND user_id=$2`, [id, req.user.id]);
      if (!r.rows[0]) return res.status(404).json({ error: 'Route not found' });
      const safe = String(r.rows[0].name).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || `route-${id}`;
      res.setHeader('Content-Type', 'application/gpx+xml; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safe}.gpx"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(routeToGpx(r.rows[0]));
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  // ======================= GARMIN =======================

  app.get('/api/garmin/status', guard, async (req, res) => {
    const kinds = Object.keys(providers).filter((k) => providerVisible(k, req.user.id));
    if (!kinds.length) return res.json({ providers: [] });
    if (!keyring) return res.status(503).json({ error: 'Garmin is temporarily unavailable' });
    try {
      const conns = new Map((await store.listConnections(req.user.id)).map((c) => [c.provider, c]));
      res.json({
        providers: kinds.map((kind) => {
          const c = conns.get(kind);
          return {
            kind,
            connectMethod: kind === 'personal' ? 'api_key' : 'redirect',
            connected: !!c,
            capabilities: providers[kind].capabilities,
            // The credential's own expiry (the API key for personal). Never the credential itself.
            expiresAt: c?.secret_expires_at ?? null,
            lastSyncAt: c?.last_sync_at ?? null,
            lastError: c?.last_error ?? null,
            // A claim younger than 10 minutes means a sync is running (on any instance).
            syncing: !!c?.sync_started_at && now() - new Date(c.sync_started_at).getTime() < 10 * 60 * 1000,
          };
        }),
      });
    } catch (e) {
      sendError(res, e);
    }
  });

  // ---------- personal ----------

  app.post('/api/garmin/personal/connect', guard, gate('personal'), needKey, async (req, res) => {
    try {
      const out = await providers.personal.connectComplete(req);
      if (out.error) return res.status(400).json({ error: out.error });
      res.status(201).json({ connected: true });
    } catch (e) {
      sendError(res, e);
    }
  });

  app.delete('/api/garmin/personal/connect', guard, gate('personal'), needKey, async (req, res) => {
    try {
      const gone = await providers.personal.disconnect(req.user.id);
      if (!gone) return notFound(res);
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e);
    }
  });

  // ---------- sync (any pull-capable provider) ----------

  async function connectedPullProviders(userId, only) {
    const conns = await store.listConnections(userId);
    return conns
      .filter((c) => providerVisible(c.provider, userId) && providers[c.provider].capabilities.pull)
      .filter((c) => !only || c.provider === only)
      .map((c) => ({ conn: c, provider: providers[c.provider] }));
  }

  app.post('/api/garmin/sync', guard, (req, res, next) => {
    // Nothing to sync for this user → 404 before the rate limiter or the key check reveal anything.
    const visible = Object.keys(providers).some((k) => providerVisible(k, req.user.id));
    return visible ? next() : notFound(res);
  }, needKey, syncLimiter, async (req, res) => {
    const only = req.body?.provider;
    if (only !== undefined && !['personal', 'business'].includes(only)) return res.status(400).json({ error: 'Unknown provider' });
    try {
      const targets = await connectedPullProviders(req.user.id, only);
      if (!targets.length) return res.status(404).json({ error: 'No Garmin connection to sync' });
      const results = [];
      for (const t of targets) results.push(await sync.syncConnection(t.conn, t.provider));
      const busy = results.every((r) => r.busy);
      res.status(busy ? 409 : 200).json({ results });
    } catch (e) {
      sendError(res, e);
    }
  });

  // ---------- business (unmounted until approved) ----------

  const webhookQueue = [];
  let draining = false;
  async function drainWebhooks() {
    if (draining) return;
    draining = true;
    try {
      while (webhookQueue.length) {
        const body = webhookQueue.shift();
        try {
          const jobs = await providers.business.handleWebhook(body);
          for (const j of Array.isArray(jobs) ? jobs : []) {
            const conn = await store.findByGarminUserId('business', j.garminUserId);
            if (conn) await sync.syncConnection(conn, providers.business, { from: j.from, to: j.to });
          }
        } catch (e) {
          logger.error(`[garmin] webhook job failed: ${e.code || 'error'}`);
        }
      }
    } finally {
      draining = false;
    }
  }

  if (businessOn) {
    // POST (it creates server-side state). Returns Garmin's authorize URL; redirect_uri is the
    // frontend route /running/devices/callback, which POSTs { code, state } to the callback below.
    app.post('/api/garmin/business/authorize', guard, needKey, async (req, res) => {
      try {
        const o = await oauth.begin(req.user.id);
        const out = await providers.business.connectInit(req, { state: o.state, codeChallenge: o.codeChallenge });
        res.json({ url: out.url });
      } catch (e) {
        sendError(res, e);
      }
    });

    app.post('/api/garmin/business/callback', guard, needKey, async (req, res) => {
      const v = await oauth.verify(req.user.id, req.body).catch(() => ({ ok: false })); // consumes the state
      if (!v.ok) return res.status(400).json({ error: 'Sign-in could not be verified. Please try again.' });
      try {
        await providers.business.connectComplete(req, v);
        res.json({ connected: true });
      } catch (e) {
        sendError(res, e);
      }
    });

    app.delete('/api/garmin/business/connect', guard, needKey, async (req, res) => {
      try {
        await providers.business.disconnect(req.user.id);
        res.json({ ok: true });
      } catch (e) {
        sendError(res, e);
      }
    });

    // Needs the raw body: A1 must skip the global JSON parser for this path (see report).
    app.post('/api/garmin/business/webhook', needKey, express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
      const p = providers.business;
      const raw = Buffer.isBuffer(req.body) ? req.body : null;
      if (!raw || !p.verifyWebhook || !p.verifyWebhook(raw, req.get(p.signatureHeader || 'x-garmin-signature'))) {
        return res.status(401).json({ error: 'Invalid signature' });
      }
      let body;
      try { body = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: 'Invalid JSON' }); }
      if (webhookQueue.length >= 1000) return res.status(503).json({ error: 'Busy' });
      webhookQueue.push(body);
      res.status(200).json({ ok: true }); // answer fast; fetch in the background
      setImmediate(drainWebhooks);
    });
  }

  // ---------- daily cron (04:00) ----------

  async function runDaily() {
    for (const kind of Object.keys(providers)) {
      const p = providers[kind];
      if (!p.capabilities.pull) continue;
      let conns = [];
      try { conns = await store.listAllConnections(kind); } catch { continue; }
      for (const c of conns) {
        if (!providerVisible(kind, c.user_id)) continue;
        await sync.syncConnection(c, p);
      }
    }
  }

  if (startCron && anyOn && keyring) {
    cron.schedule('0 4 * * *', () => { runDaily().catch(() => logger.error('[garmin] daily sync failed')); },
      env.GARMIN_CRON_TZ ? { timezone: env.GARMIN_CRON_TZ } : undefined);
  }

  ready.internals = { store, sync, providers, runDaily, oauth, webhookQueue };
  return ready;
}

module.exports = { registerGarmin, routeToGpx, xmlEscape };
