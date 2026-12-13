// garmin/index.js — registerGarmin(app, deps): Garmin connections + sync, file import, GPX export.
//
// Mounted from server.js (by A1) the same way as running.js:
//   const garminReady = registerGarmin(app, { query, requireAuth, FORBIDDEN, startCron: require.main === module });
//
// Routes
//   POST   /api/running/import                     FIT/GPX/TCX/zip upload — every member, no Garmin account needed
//   GET    /api/running/routes/:id/export.gpx      route → GPX (import into Garmin Connect → Courses)
//   GET    /api/garmin/status                      { providers: [{ kind, connected, capabilities, ... }] }
//   POST   /api/garmin/personal/connect            { apiKey, expiresAt } — allow-listed users only
//   DELETE /api/garmin/personal/connect
//   POST   /api/garmin/sync                        { provider? } — any connected pull provider, 6/hour/user
//   GET    /api/garmin/business/authorize          only when GARMIN_BUSINESS_ENABLED=true
//   GET    /api/garmin/business/callback           〃
//   DELETE /api/garmin/business/connect            〃
//   POST   /api/garmin/business/webhook            〃 (no user auth; Garmin-signed)
//
// Fail-closed rules: a provider that is off, or a personal-API user not on the allow-list, gets 404.
// Any provider on but GARMIN_ENC_KEY missing/invalid → every /api/garmin route returns 503.

const express = require('express');
const multer = require('multer');
const path = require('path');
const { rateLimit } = require('express-rate-limit');

const { loadKeyring, createCipher, createStore, CryptoUnavailable, DecryptError } = require('./store');
const { createParser, walkZip, FileError } = require('./fit');
const { ingestActivities } = require('./ingest');
const { createSync } = require('./sync');
const { createPersonalProvider } = require('./providers/personal');
const { createBusinessProvider } = require('./providers/business');
const { createOAuth } = require('./providers/oauth');
const { NotImplemented, ProviderError, assertProvider } = require('./providers/common');

const UPLOAD_MAX = 10 * 1024 * 1024;
const IMPORT_MAX_ACTIVITIES = 5000;
const UPLOAD_EXTS = ['.fit', '.gpx', '.tcx', '.zip'];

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
    query, requireAuth, FORBIDDEN,
    env = process.env, fetch = globalThis.fetch, sleep, now = () => Date.now(),
    logger = console, startCron = false, cron = require('node-cron'),
    providers: providerOverrides = {},
  } = deps;

  const personalOn = flag(env.GARMIN_PERSONAL_ENABLED);
  const businessOn = flag(env.GARMIN_BUSINESS_ENABLED);
  const allowList = idList(env.GARMIN_PERSONAL_ALLOWED_USER_IDS);
  const keyring = loadKeyring(env);
  const cipher = createCipher(keyring);
  const anyOn = personalOn || businessOn;
  if (anyOn && !keyring) logger.error('[garmin] GARMIN_ENC_KEY is missing or invalid — Garmin routes are disabled (503)');

  const store = createStore({ query, cipher });
  const sync = createSync({ query, store, now, logger });
  const oauth = createOAuth({ cipher, env, now });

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

  // ---------- schema ----------
  const ready = store.ready.catch((e) => logger.error('[garmin] table init error:', e.code || 'unknown'));

  // ======================= FILE IMPORT (all members) =======================

  const upload = multer({
    storage: multer.memoryStorage(), // never written to disk
    limits: { fileSize: UPLOAD_MAX, files: 1, fields: 0, parts: 1 },
    fileFilter(_req, file, cb) {
      const ext = path.extname(String(file.originalname || '')).toLowerCase();
      if (UPLOAD_EXTS.includes(ext)) cb(null, true);
      else cb(new FileError('UNSUPPORTED', 'Upload a .fit, .gpx, .tcx or .zip file'));
    },
  });

  function uploadOne(req, res, next) {
    upload.single('file')(req, res, (err) => {
      if (!err) return next();
      if (err instanceof FileError) return res.status(400).json({ error: err.message });
      if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Files must be 10 MB or smaller' });
      return res.status(400).json({ error: 'Upload exactly one file in the "file" field' });
    });
  }

  app.post('/api/running/import', guard, importLimiter, uploadOne, async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const name = String(req.file.originalname || '');
    const ext = path.extname(name).toLowerCase();
    const parser = createParser();
    const found = [];
    let failed = 0, files = 0;
    try {
      const take = async (fileName, buf) => {
        files++;
        try {
          for (const a of await parser.parse(fileName, buf)) {
            if (found.length >= IMPORT_MAX_ACTIVITIES) break;
            found.push({ ...a, external_id: null, provider: 'file', raw_ref: null });
          }
        } catch (e) {
          if (ext !== '.zip') throw e; // a single bad file is the whole request's error
          failed++;                    // inside a zip, skip it and carry on
        }
      };
      if (ext === '.zip') await walkZip(req.file.buffer, take);
      else await take(name, req.file.buffer);
      const r = await ingestActivities(query, req.user.id, found);
      res.json({ files, failed_files: failed, found: found.length, inserted: r.inserted, duplicates: r.duplicates, skipped: r.skipped, ids: r.ids });
    } catch (e) {
      if (e instanceof FileError) {
        return res.status(e.code === 'ZIP_TOO_LARGE' || e.code === 'ZIP_TOO_MANY' ? 413 : 400).json({ error: e.message });
      }
      logger.error('[garmin] import failed');
      res.status(500).json({ error: 'Server error' });
    } finally {
      parser.close().catch(() => {});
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
            syncing: sync.isRunning(req.user.id, kind),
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
    app.get('/api/garmin/business/authorize', guard, needKey, async (req, res) => {
      try {
        const o = oauth.begin(req.user.id);
        const out = await providers.business.connectInit(req, { state: o.state, codeChallenge: o.codeChallenge });
        res.cookie(o.cookie.name, o.cookie.value, o.cookie.options);
        res.json({ url: out.url });
      } catch (e) {
        sendError(res, e);
      }
    });

    app.get('/api/garmin/business/callback', guard, needKey, async (req, res) => {
      const v = oauth.verifyCallback(req);
      oauth.clearCookie(res); // single use, whatever the outcome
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
