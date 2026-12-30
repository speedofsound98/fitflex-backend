// running.js — Strava-style running: saved routes, logged runs, weekly-mileage stats.
// Member-only (role 'user'); every query is scoped to req.user.id.
// Mounted from server.js via registerRunning(app, deps); returns a promise that
// resolves once the tables exist (tests await it).

const MAX_WAYPOINTS = 500;
const MAX_GEOMETRY = 10000;
const THUMB_POINTS = 60;
const DAY_MS = 864e5;
// visibility: who else can see your running. Private by default; 'friends' = mutual follows.
const VISIBILITY = ['private', 'friends', 'public'];
const DEFAULT_PREFS = { unit: 'km', weekly_goal_km: null, visibility: 'private' };
const { rateLimit, MemoryStore } = require('express-rate-limit');
const { registerRunningProfile } = require('./running-profile');
const { registerRunningBests } = require('./running-bests');
const { registerTrainingPlan } = require('./training-plan');
const { registerTogether } = require('./together');
const { registerRunningWrapped } = require('./running-wrapped');

// Strict number parsing: real JSON numbers, or plain numeric strings (query params).
// Number() alone would accept [5000], true, null and "" (→ 0); those are NaN here.
// A flat character class (no nested quantifiers); Number() then rejects malformed ones like "1-2".
const NUMERIC_CHARS = /^[0-9eE+.-]+$/;
function strictNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v !== 'string') return NaN;
  const t = v.trim();
  if (!t || t.length > 32 || !NUMERIC_CHARS.test(t)) return NaN;
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
}

// ---------- validation helpers ----------

// [[lat,lng],...] → rounded copy, or null if anything is malformed.
function parseLatLngs(v, { min = 2, max = MAX_GEOMETRY } = {}) {
  if (!Array.isArray(v) || v.length < min || v.length > max) return null;
  const out = [];
  for (const p of v) {
    if (!Array.isArray(p) || p.length < 2) return null;
    const lat = strictNum(p[0]), lng = strictNum(p[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
    out.push([Math.round(lat * 1e6) / 1e6, Math.round(lng * 1e6) / 1e6]);
  }
  return out;
}

// Integer in [min,max], or undefined when absent, or NaN when invalid.
function intIn(v, min, max) {
  if (v === undefined || v === null) return undefined;
  const n = Math.round(strictNum(v));
  return Number.isFinite(n) && n >= min && n <= max ? n : NaN;
}

function cleanText(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function haversine([lat1, lng1], [lat2, lng2]) {
  const R = 6371008.8, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function pathLength(pts) {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += haversine(pts[i - 1], pts[i]);
  return Math.round(d);
}

// Evenly sample a polyline down to n points (keeps both ends) for list thumbnails.
function thin(pts, n = THUMB_POINTS) {
  if (!Array.isArray(pts) || pts.length <= n) return pts || null;
  const step = (pts.length - 1) / (n - 1);
  return Array.from({ length: n }, (_, i) => pts[Math.round(i * step)]);
}

function validTz(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

const num = (v) => (v === null || v === undefined ? null : Number(v));

function shapeActivity(a, { full = false } = {}) {
  return {
    id: a.id,
    route_id: a.route_id,
    route_name: a.route_name ?? null,
    title: a.title,
    started_at: a.started_at,
    distance_m: a.distance_m,
    duration_s: a.duration_s,
    elevation_gain_m: a.elevation_gain_m,
    notes: a.notes,
    source: a.source,
    geometry: full ? a.geometry : thin(a.geometry),
    created_at: a.created_at,
    // Lists carry only the summary (cheap, from a JSONB path); the run page gets laps and streams too.
    summary: (full ? a.details?.summary : a.summary) ?? null,
    format: (full ? a.details?.format : a.format) ?? null,
    ...(full ? { details: a.details ?? null, data_score: a.data_score ?? 0 } : {}),
  };
}

function shapeRoute(r, { full = false } = {}) {
  return {
    id: r.id,
    name: r.name,
    distance_m: r.distance_m,
    elevation_gain_m: r.elevation_gain_m,
    snap: r.snap,
    waypoints: full ? r.waypoints : undefined,
    geometry: full ? r.geometry : thin(r.geometry),
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

function registerRunning(app, { query, withTransaction, notify, requireAuth, FORBIDDEN }) {
  // ---------- schema ----------
  const ready = query(`
    CREATE TABLE IF NOT EXISTS run_routes (
      id               SERIAL PRIMARY KEY,
      user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name             TEXT NOT NULL,
      waypoints        JSONB NOT NULL,
      geometry         JSONB NOT NULL,
      distance_m       INTEGER NOT NULL CHECK (distance_m >= 0),
      elevation_gain_m INTEGER CHECK (elevation_gain_m >= 0),
      snap             BOOLEAN NOT NULL DEFAULT TRUE,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`)
    .then(() => query(`CREATE INDEX IF NOT EXISTS idx_run_routes_user ON run_routes(user_id, updated_at DESC)`))
    .then(() => query(`
      CREATE TABLE IF NOT EXISTS run_activities (
        id               SERIAL PRIMARY KEY,
        user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        route_id         INTEGER REFERENCES run_routes(id) ON DELETE SET NULL,
        title            TEXT NOT NULL,
        started_at       TIMESTAMPTZ NOT NULL,
        distance_m       INTEGER NOT NULL CHECK (distance_m > 0),
        duration_s       INTEGER NOT NULL CHECK (duration_s > 0),
        elevation_gain_m INTEGER CHECK (elevation_gain_m >= 0),
        notes            TEXT,
        source           TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','gpx','route')),
        geometry         JSONB,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`))
    .then(() => query(`CREATE INDEX IF NOT EXISTS idx_run_activities_user ON run_activities(user_id, started_at DESC)`))
    .then(() => query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS running_prefs JSONB`))
    // Garmin / file imports: a provider id for idempotent re-imports, and the 'garmin' source.
    .then(() => query(`ALTER TABLE run_activities ADD COLUMN IF NOT EXISTS external_id TEXT`))
    .then(() => query(`ALTER TABLE run_activities DROP CONSTRAINT IF EXISTS run_activities_source_check`))
    .then(() => query(`ALTER TABLE run_activities ADD CONSTRAINT run_activities_source_check
                         CHECK (source IN ('manual','gpx','route','garmin'))`))
    .then(() => query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_run_activities_external ON run_activities(user_id, external_id)`))
    // Rich imported data (summary, laps, chart streams; see garmin/details.js), how much data this copy
    // has (decides which duplicate is kept), and whether the member named the run themselves.
    .then(() => query(`ALTER TABLE run_activities ADD COLUMN IF NOT EXISTS details JSONB`))
    .then(() => query(`ALTER TABLE run_activities ADD COLUMN IF NOT EXISTS data_score SMALLINT NOT NULL DEFAULT 0`))
    .then(() => query(`ALTER TABLE run_activities ADD COLUMN IF NOT EXISTS title_custom BOOLEAN NOT NULL DEFAULT FALSE`))
    .catch(e => console.error('[running] table init error:', e.message));

  // Members only — studios have no runs. Runs after requireAuth.
  function requireMember(req, res, next) {
    if (req.user?.role !== 'user') return res.status(403).json(FORBIDDEN);
    next();
  }
  const guard = [requireAuth, requireMember];
  // Writes are rate-limited per member (Security requirement 8). Reads stay unlimited.
  const limiterStore = new MemoryStore();
  const writeLimiter = rateLimit({
    store: limiterStore,
    windowMs: 60 * 1000, limit: 60, keyGenerator: (req) => `run:${req.user.id}`,
    standardHeaders: true, legacyHeaders: false, validate: { keyGeneratorIpFallback: false },
    message: { error: 'Too many changes. Try again in a minute.' },
  });

  // Invitations reach someone else's screen, so they have a tighter limit of their own.
  const inviteStore = new MemoryStore();
  const inviteLimiter = rateLimit({
    store: inviteStore,
    windowMs: 60 * 60 * 1000, limit: 30, keyGenerator: (req) => `invite:${req.user.id}`,
    standardHeaders: true, legacyHeaders: false, validate: { keyGeneratorIpFallback: false },
    message: { error: 'Too many invitations. Try again in an hour.', code: 'limit' },
  });

  const idParam = (req) => {
    const n = Number(req.params.id);
    return Number.isInteger(n) && n > 0 && n < 2 ** 31 ? n : null;
  };

  // ======================= ROUTES =======================

  app.get('/api/running/routes', guard, async (req, res) => {
    try {
      const r = await query(
        `SELECT id, name, distance_m, elevation_gain_m, snap, geometry, created_at, updated_at
           FROM run_routes WHERE user_id=$1 ORDER BY updated_at DESC LIMIT 200`,
        [req.user.id]
      );
      res.json({ routes: r.rows.map(x => shapeRoute(x)) });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  app.get('/api/running/routes/:id', guard, async (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).json({ error: 'Route not found' });
    try {
      const r = await query(`SELECT * FROM run_routes WHERE id=$1 AND user_id=$2`, [id, req.user.id]);
      if (!r.rows[0]) return res.status(404).json({ error: 'Route not found' });
      res.json({ route: shapeRoute(r.rows[0], { full: true }) });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  // Validates a route body. `partial` allows omitting fields (PATCH).
  function readRouteBody(body, partial) {
    const out = {};
    if (!partial || body.name !== undefined) {
      out.name = cleanText(body.name, 120);
      if (!out.name) return { error: 'A route name is required' };
    }
    if (!partial || body.waypoints !== undefined || body.geometry !== undefined) {
      out.waypoints = parseLatLngs(body.waypoints, { min: 2, max: MAX_WAYPOINTS });
      if (!out.waypoints) return { error: 'A route needs 2 or more valid waypoints' };
      // No snapped geometry → straight lines between waypoints.
      out.geometry = body.geometry === undefined || body.geometry === null
        ? out.waypoints
        : parseLatLngs(body.geometry);
      if (!out.geometry) return { error: 'Invalid route geometry' };
      // Distance is always derived from the geometry, never trusted from the client.
      out.distance_m = pathLength(out.geometry);
      out.snap = body.snap !== false;
    }
    if (body.elevation_gain_m !== undefined) {
      const e = intIn(body.elevation_gain_m, 0, 20000);
      if (Number.isNaN(e)) return { error: 'Invalid elevation gain' };
      out.elevation_gain_m = e ?? null;
    }
    return { value: out };
  }

  app.post('/api/running/routes', guard, writeLimiter, async (req, res) => {
    const { value, error } = readRouteBody(req.body || {}, false);
    if (error) return res.status(400).json({ error });
    try {
      const r = await query(
        `INSERT INTO run_routes (user_id, name, waypoints, geometry, distance_m, elevation_gain_m, snap)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [req.user.id, value.name, JSON.stringify(value.waypoints), JSON.stringify(value.geometry),
         value.distance_m, value.elevation_gain_m ?? null, value.snap]
      );
      res.status(201).json({ route: shapeRoute(r.rows[0], { full: true }) });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  app.patch('/api/running/routes/:id', guard, writeLimiter, async (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).json({ error: 'Route not found' });
    const { value, error } = readRouteBody(req.body || {}, true);
    if (error) return res.status(400).json({ error });
    const cols = Object.keys(value);
    if (!cols.length) return res.status(400).json({ error: 'Nothing to update' });
    const sets = cols.map((c, i) => `${c}=$${i + 3}`);
    const vals = cols.map(c => (c === 'waypoints' || c === 'geometry' ? JSON.stringify(value[c]) : value[c]));
    try {
      // Column names come from a fixed allow-list (readRouteBody's keys); every value is a $n parameter.
      /* eslint-disable no-restricted-syntax -- allow-listed column builder, see above */
      const r = await query(
        // nosemgrep: javascript.express.security.injection.tainted-sql-string.tainted-sql-string
        `UPDATE run_routes SET ${sets.join(', ')}, updated_at=NOW()
          WHERE id=$1 AND user_id=$2 RETURNING *`,
        [id, req.user.id, ...vals]
      );
      /* eslint-enable no-restricted-syntax */
      if (!r.rows[0]) return res.status(404).json({ error: 'Route not found' });
      res.json({ route: shapeRoute(r.rows[0], { full: true }) });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  app.delete('/api/running/routes/:id', guard, writeLimiter, async (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).json({ error: 'Route not found' });
    try {
      const r = await query(`DELETE FROM run_routes WHERE id=$1 AND user_id=$2`, [id, req.user.id]);
      if (!r.rowCount) return res.status(404).json({ error: 'Route not found' });
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  // ======================= ACTIVITIES =======================

  app.get('/api/running/activities', guard, async (req, res) => {
    const limit = intIn(req.query.limit, 1, 50) || 20;
    // Keyset cursor: (started_at, id) of the last row seen, so equal timestamps don't skip rows.
    const before = req.query.before ? new Date(req.query.before) : null;
    // Valid JS dates can still be outside Postgres' timestamptz range (e.g. year -271821).
    if (before && (Number.isNaN(before.getTime()) || before.getUTCFullYear() < 1900 || before.getUTCFullYear() > 9999)) {
      return res.status(400).json({ error: 'Invalid cursor' });
    }
    const beforeId = intIn(req.query.before_id, 1, 2 ** 31 - 1);
    if (Number.isNaN(beforeId)) return res.status(400).json({ error: 'Invalid cursor' });
    try {
      const r = await query(
        `SELECT a.id, a.route_id, a.title, a.started_at, a.distance_m, a.duration_s, a.elevation_gain_m, a.notes,
                a.source, a.geometry, a.created_at, a.details->'summary' AS summary, a.details->>'format' AS format,
                rt.name AS route_name
           FROM run_activities a LEFT JOIN run_routes rt ON rt.id = a.route_id
          WHERE a.user_id=$1
            AND ($2::timestamptz IS NULL
                 OR a.started_at < $2
                 OR (a.started_at = $2 AND $4::int IS NOT NULL AND a.id < $4))
          ORDER BY a.started_at DESC, a.id DESC
          LIMIT $3`,
        [req.user.id, before, limit, beforeId ?? null]
      );
      res.json({ activities: r.rows.map(a => shapeActivity(a)) });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  app.get('/api/running/activities/:id', guard, async (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).json({ error: 'Run not found' });
    try {
      const r = await query(
        `SELECT a.*, rt.name AS route_name
           FROM run_activities a LEFT JOIN run_routes rt ON rt.id = a.route_id
          WHERE a.id=$1 AND a.user_id=$2`,
        [id, req.user.id]
      );
      if (!r.rows[0]) return res.status(404).json({ error: 'Run not found' });
      res.json({ activity: shapeActivity(r.rows[0], { full: true }) });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  // Validates an activity body; resolves route ownership. `partial` for PATCH.
  async function readActivityBody(body, userId, partial) {
    const out = {};
    const has = (k) => !partial || body[k] !== undefined;

    if (body.geometry !== undefined && body.geometry !== null) {
      out.geometry = parseLatLngs(body.geometry);
      if (!out.geometry) return { error: 'Invalid run geometry' };
    } else if (partial && body.geometry === null) {
      out.geometry = null;
    }

    if (body.route_id !== undefined && body.route_id !== null) {
      const rid = intIn(body.route_id, 1, 2 ** 31 - 1);
      if (!rid) return { error: 'Invalid route' };
      const r = await query(`SELECT id, geometry, distance_m, elevation_gain_m FROM run_routes WHERE id=$1 AND user_id=$2`, [rid, userId]);
      if (!r.rows[0]) return { error: 'Invalid route' };
      out.route_id = rid;
      out._route = r.rows[0];
    } else if (partial && body.route_id === null) {
      out.route_id = null;
    }

    if (has('started_at')) {
      const d = new Date(body.started_at);
      if (Number.isNaN(d.getTime())) return { error: 'A valid start time is required' };
      if (d.getTime() > Date.now() + DAY_MS) return { error: 'Start time is in the future' };
      if (d.getFullYear() < 1990) return { error: 'Start time is too far in the past' };
      out.started_at = d.toISOString();
    }

    if (has('distance_m')) {
      let dist = intIn(body.distance_m, 1, 1000000);
      // Fall back to the route's or the track's length when distance is omitted.
      if (dist === undefined && !partial) dist = out._route?.distance_m || (out.geometry && pathLength(out.geometry)) || undefined;
      if (!dist) return { error: 'Distance must be between 1 m and 1000 km' };
      out.distance_m = dist;
    }

    if (has('duration_s')) {
      const dur = intIn(body.duration_s, 1, 7 * 86400);
      if (!dur) return { error: 'Duration must be between 1 second and 7 days' };
      out.duration_s = dur;
    }

    if (body.elevation_gain_m !== undefined) {
      const e = intIn(body.elevation_gain_m, 0, 20000);
      if (Number.isNaN(e)) return { error: 'Invalid elevation gain' };
      out.elevation_gain_m = e ?? null;
    } else if (!partial) {
      out.elevation_gain_m = out._route?.elevation_gain_m ?? null;
    }

    if (has('title')) {
      out.title = cleanText(body.title, 120);
      // A title the member typed survives a later import of a richer copy of the same run.
      out.title_custom = !!out.title;
      if (!out.title && !partial) out.title = defaultTitle(out.started_at, body.tz);
      if (!out.title) return { error: 'A title is required' };
    }
    if (body.notes !== undefined) out.notes = cleanText(body.notes, 2000) || null;

    if (!partial) {
      // Server-decided: 'gpx'/'garmin' are only set by the import and sync code paths, never by a client.
      out.source = out.route_id ? 'route' : 'manual';
      if (!out.geometry && out._route) out.geometry = out._route.geometry;
    }
    delete out._route;
    return { value: out };
  }

  // "Morning Run" etc., by the runner's local hour (body.tz), falling back to UTC.
  function defaultTitle(iso, tz) {
    let h = new Date(iso).getUTCHours();
    if (validTz(tz)) {
      h = Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(new Date(iso)));
    }
    const part = h < 5 ? 'Night' : h < 12 ? 'Morning' : h < 17 ? 'Afternoon' : h < 21 ? 'Evening' : 'Night';
    return `${part} Run`;
  }

  const ACT_COLS = ['route_id', 'title', 'title_custom', 'started_at', 'distance_m', 'duration_s', 'elevation_gain_m', 'notes', 'source', 'geometry'];

  app.post('/api/running/activities', guard, writeLimiter, async (req, res) => {
    try {
      const { value, error } = await readActivityBody(req.body || {}, req.user.id, false);
      if (error) return res.status(400).json({ error });
      const vals = ACT_COLS.map(c => (c === 'geometry' ? (value.geometry ? JSON.stringify(value.geometry) : null) : value[c] ?? null));
      const r = await query(
        // eslint-disable-next-line no-restricted-syntax -- column names come from a fixed allow-list (ACT_COLS); every value is a $n parameter
        `INSERT INTO run_activities (user_id, ${ACT_COLS.join(', ')})
         VALUES ($1, ${ACT_COLS.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING *`,
        [req.user.id, ...vals]
      );
      res.status(201).json({ activity: shapeActivity(r.rows[0], { full: true }) });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  app.patch('/api/running/activities/:id', guard, writeLimiter, async (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).json({ error: 'Run not found' });
    try {
      const { value, error } = await readActivityBody(req.body || {}, req.user.id, true);
      if (error) return res.status(400).json({ error });
      const cols = Object.keys(value).filter(c => ACT_COLS.includes(c));
      if (!cols.length) return res.status(400).json({ error: 'Nothing to update' });
      const vals = cols.map(c => (c === 'geometry' ? (value.geometry ? JSON.stringify(value.geometry) : null) : value[c]));
      // Column names come from a fixed allow-list (cols filtered by ACT_COLS); every value is a $n parameter.
      /* eslint-disable no-restricted-syntax -- allow-listed column builder, see above */
      const r = await query(
        // nosemgrep: javascript.express.security.injection.tainted-sql-string.tainted-sql-string
        `UPDATE run_activities SET ${cols.map((c, i) => `${c}=$${i + 3}`).join(', ')}
          WHERE id=$1 AND user_id=$2 RETURNING *`,
        [id, req.user.id, ...vals]
      );
      /* eslint-enable no-restricted-syntax */
      if (!r.rows[0]) return res.status(404).json({ error: 'Run not found' });
      res.json({ activity: shapeActivity(r.rows[0], { full: true }) });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  app.delete('/api/running/activities/:id', guard, writeLimiter, async (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).json({ error: 'Run not found' });
    try {
      const r = await query(`DELETE FROM run_activities WHERE id=$1 AND user_id=$2`, [id, req.user.id]);
      if (!r.rowCount) return res.status(404).json({ error: 'Run not found' });
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  // ======================= PREFS =======================

  async function getPrefs(userId) {
    const r = await query(`SELECT running_prefs FROM users WHERE id=$1`, [userId]);
    return { ...DEFAULT_PREFS, ...(r.rows[0]?.running_prefs || {}) };
  }

  app.get('/api/running/prefs', guard, async (req, res) => {
    try { res.json({ prefs: await getPrefs(req.user.id) }); } catch { res.status(500).json({ error: 'Server error' }); }
  });

  app.patch('/api/running/prefs', guard, writeLimiter, async (req, res) => {
    const body = req.body || {};
    const next = {};
    if (body.unit !== undefined) {
      if (body.unit !== 'km' && body.unit !== 'mi') return res.status(400).json({ error: 'Unit must be km or mi' });
      next.unit = body.unit;
    }
    if (body.weekly_goal_km !== undefined) {
      if (body.weekly_goal_km === null) next.weekly_goal_km = null;
      else {
        const g = strictNum(body.weekly_goal_km);
        if (!Number.isFinite(g) || g <= 0 || g > 1000) return res.status(400).json({ error: 'Weekly goal must be 0–1000 km' });
        next.weekly_goal_km = Math.round(g * 10) / 10;
      }
    }
    if (body.visibility !== undefined) {
      if (!VISIBILITY.includes(body.visibility)) return res.status(400).json({ error: 'Visibility must be private, friends or public' });
      next.visibility = body.visibility;
    }
    try {
      const prefs = { ...(await getPrefs(req.user.id)), ...next };
      await query(`UPDATE users SET running_prefs=$2 WHERE id=$1`, [req.user.id, JSON.stringify(prefs)]);
      res.json({ prefs });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  // ======================= STATS =======================
  // Weekly buckets are Monday-start in the caller's timezone; empty weeks are zeros.

  // Weekly buckets, this week's days and totals for one runner. Shared by your own Progress
  // page and by the read-only view of another runner (which never gets geometry or notes).
  async function computeStats(uid, tz, weeks) {
    const weekly = await query(
      `WITH w AS (
         SELECT generate_series(
           date_trunc('week', now() AT TIME ZONE $2) - ($3::int - 1) * interval '1 week',
           date_trunc('week', now() AT TIME ZONE $2),
           interval '1 week') AS week_start)
       SELECT to_char(w.week_start, 'YYYY-MM-DD') AS week_start,
              COALESCE(SUM(a.distance_m), 0)        AS distance_m,
              COALESCE(SUM(a.duration_s), 0)        AS duration_s,
              COALESCE(SUM(a.elevation_gain_m), 0)  AS elevation_gain_m,
              COUNT(a.id)                           AS runs
         FROM w LEFT JOIN run_activities a
           ON a.user_id = $1 AND date_trunc('week', a.started_at AT TIME ZONE $2) = w.week_start
        GROUP BY w.week_start ORDER BY w.week_start`,
      [uid, tz, weeks]
    );

    const days = await query(
      `WITH d AS (
         SELECT generate_series(
           date_trunc('week', now() AT TIME ZONE $2),
           date_trunc('week', now() AT TIME ZONE $2) + interval '6 days',
           interval '1 day') AS day)
       SELECT to_char(d.day, 'YYYY-MM-DD') AS date,
              COALESCE(SUM(a.distance_m), 0) AS distance_m,
              COUNT(a.id)                    AS runs
         FROM d LEFT JOIN run_activities a
           ON a.user_id = $1 AND date_trunc('day', a.started_at AT TIME ZONE $2) = d.day
        GROUP BY d.day ORDER BY d.day`,
      [uid, tz]
    );

    const totals = await query(
      `SELECT
         COALESCE(SUM(distance_m) FILTER (WHERE started_at AT TIME ZONE $2 >= date_trunc('month', now() AT TIME ZONE $2)), 0) AS month_m,
         COUNT(*)                 FILTER (WHERE started_at AT TIME ZONE $2 >= date_trunc('month', now() AT TIME ZONE $2))      AS month_runs,
         COALESCE(SUM(distance_m) FILTER (WHERE started_at AT TIME ZONE $2 >= date_trunc('year',  now() AT TIME ZONE $2)), 0) AS ytd_m,
         COUNT(*)                 FILTER (WHERE started_at AT TIME ZONE $2 >= date_trunc('year',  now() AT TIME ZONE $2))      AS ytd_runs,
         COALESCE(SUM(distance_m), 0) AS all_m,
         COUNT(*)                     AS all_runs,
         MAX(distance_m)              AS longest_m,
         MIN(duration_s::float8 / distance_m) FILTER (WHERE distance_m >= 1000) AS best_pace_s_per_m,
         (ARRAY_AGG(id ORDER BY distance_m DESC, started_at))[1] AS longest_id,
         (ARRAY_AGG(id ORDER BY duration_s::float8 / distance_m, started_at) FILTER (WHERE distance_m >= 1000))[1] AS best_pace_id
       FROM run_activities WHERE user_id = $1`,
      [uid, tz]
    );

    const t = totals.rows[0];
    const weeklyRows = weekly.rows.map(w => ({
      week_start: w.week_start,
      distance_m: Number(w.distance_m),
      duration_s: Number(w.duration_s),
      elevation_gain_m: Number(w.elevation_gain_m),
      runs: Number(w.runs),
    }));
    return {
      tz,
      weekly: weeklyRows,
      this_week: {
        ...weeklyRows[weeklyRows.length - 1],
        days: days.rows.map(d => ({ date: d.date, distance_m: Number(d.distance_m), runs: Number(d.runs) })),
      },
      totals: {
        month: { distance_m: Number(t.month_m), runs: Number(t.month_runs) },
        ytd: { distance_m: Number(t.ytd_m), runs: Number(t.ytd_runs) },
        all: { distance_m: Number(t.all_m), runs: Number(t.all_runs) },
        longest_m: num(t.longest_m),
        longest_id: num(t.longest_id),
        best_pace_id: num(t.best_pace_id),
        best_pace_s_per_km: t.best_pace_s_per_m == null ? null : Math.round(Number(t.best_pace_s_per_m) * 1000),
      },
    };
  }

  app.get('/api/running/stats', guard, async (req, res) => {
    const weeks = intIn(req.query.weeks, 1, 104) || 12;
    const tz = validTz(req.query.tz) ? req.query.tz : 'UTC';
    try {
      res.json({ ...(await computeStats(req.user.id, tz, weeks)), prefs: await getPrefs(req.user.id) });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  // ======================= OTHER RUNNERS =======================
  // Each member picks who sees their running (prefs.visibility):
  //   private → only them · friends → people they follow who follow them back · public → any signed-in member.
  // Others get weekly stats, totals and a recent-runs list: never GPS geometry, notes, route names or goals.
  // The can_view rule is spelled out in each query below (the SQL lint bans ${} fragments); keep them in step.

  // GET /api/running/people            → your followers, people you follow, and public runners
  // GET /api/running/people?q=name     → member search by name (≥ 2 chars), for finding friends to follow
  app.get('/api/running/people', guard, writeLimiter, async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 50) : '';
    const me = req.user.id;
    try {
      let r;
      if (q) {
        if (q.length < 2) return res.json({ people: [] });
        const like = `%${q.replace(/[\\%_]/g, c => `\\${c}`)}%`;
        // Only members who keep their name public (users.public_fields, default 'name') are searchable.
        r = await query(
          `SELECT u.id, u.name,
                  EXISTS (SELECT 1 FROM user_follows f WHERE f.follower_id = $1 AND f.following_id = u.id) AS i_follow,
                  EXISTS (SELECT 1 FROM user_follows f WHERE f.follower_id = u.id AND f.following_id = $1) AS follows_me,
                  (COALESCE(u.running_prefs->>'visibility', 'private') = 'public'
                    OR (COALESCE(u.running_prefs->>'visibility', 'private') = 'friends'
                        AND EXISTS (SELECT 1 FROM user_follows f1 WHERE f1.follower_id = $1 AND f1.following_id = u.id)
                        AND EXISTS (SELECT 1 FROM user_follows f2 WHERE f2.follower_id = u.id AND f2.following_id = $1))) AS can_view
             FROM users u
            WHERE u.id <> $1 AND u.name ILIKE $2
              AND (',' || COALESCE(u.public_fields, 'name') || ',') LIKE '%,name,%'
            ORDER BY u.name LIMIT 20`,
          [me, like]
        );
      } else {
        r = await query(
          `SELECT u.id, u.name,
                  EXISTS (SELECT 1 FROM user_follows f WHERE f.follower_id = $1 AND f.following_id = u.id) AS i_follow,
                  EXISTS (SELECT 1 FROM user_follows f WHERE f.follower_id = u.id AND f.following_id = $1) AS follows_me,
                  (COALESCE(u.running_prefs->>'visibility', 'private') = 'public'
                    OR (COALESCE(u.running_prefs->>'visibility', 'private') = 'friends'
                        AND EXISTS (SELECT 1 FROM user_follows f1 WHERE f1.follower_id = $1 AND f1.following_id = u.id)
                        AND EXISTS (SELECT 1 FROM user_follows f2 WHERE f2.follower_id = u.id AND f2.following_id = $1))) AS can_view
             FROM users u
            WHERE u.id <> $1
              AND (EXISTS (SELECT 1 FROM user_follows f WHERE f.follower_id = $1 AND f.following_id = u.id)
                OR EXISTS (SELECT 1 FROM user_follows f WHERE f.follower_id = u.id AND f.following_id = $1)
                OR COALESCE(u.running_prefs->>'visibility', 'private') = 'public')
            ORDER BY (SELECT MAX(started_at) FROM run_activities a WHERE a.user_id = u.id) DESC NULLS LAST, u.name
            LIMIT 50`,
          [me]
        );
      }
      res.json({ people: r.rows });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  // GET /api/running/users/:id?tz= — a runner's progress, if they share it with you.
  // Not shared and doesn't exist look the same (404), so this can't probe settings.
  app.get('/api/running/users/:id', guard, async (req, res) => {
    const id = idParam(req);
    const me = req.user.id;
    const tz = validTz(req.query.tz) ? req.query.tz : 'UTC';
    if (!id) return res.status(404).json({ error: 'Not available' });
    try {
      const u = await query(
        `SELECT u.id, u.name, COALESCE(u.running_prefs->>'visibility', 'private') AS visibility,
                (u.id = $1 OR (COALESCE(u.running_prefs->>'visibility', 'private') = 'public'
                    OR (COALESCE(u.running_prefs->>'visibility', 'private') = 'friends'
                        AND EXISTS (SELECT 1 FROM user_follows f1 WHERE f1.follower_id = $1 AND f1.following_id = u.id)
                        AND EXISTS (SELECT 1 FROM user_follows f2 WHERE f2.follower_id = u.id AND f2.following_id = $1)))) AS can_view
           FROM users u WHERE u.id = $2`,
        [me, id]
      );
      const runner = u.rows[0];
      if (!runner || !runner.can_view) return res.status(404).json({ error: 'Not available' });
      const recent = await query(
        `SELECT id, title, started_at, distance_m, duration_s, elevation_gain_m
           FROM run_activities WHERE user_id = $1 ORDER BY started_at DESC, id DESC LIMIT 10`,
        [id]
      );
      const stats = await computeStats(id, tz, 12);
      delete stats.this_week.days;
      delete stats.totals.longest_id;   // links to their runs are for the runner only
      delete stats.totals.best_pace_id;
      res.json({
        runner: { id: runner.id, name: runner.name, visibility: runner.visibility },
        ...stats,
        recent: recent.rows,
      });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  // Habits + private heatmap for route suggestions (running-profile.js).
  const profileReady = registerRunningProfile(app, { query, guard, validTz });
  // Best efforts per distance, year-to-date and all time (running-bests.js).
  const bests = ready.then(() => registerRunningBests(app, { query, guard, validTz }));
  const bestsReady = bests.then(b => b.ready);
  // Training plans, ticked by the member's runs, alone or shared (training-plan.js).
  const plansReady = ready.then(() => registerTrainingPlan(app, { query, notify, guard, writeLimiter, inviteLimiter, validTz }));
  // Runs done together (together.js).
  const togetherReady = ready.then(() => registerTogether(app, { query, withTransaction, notify, guard, writeLimiter, inviteLimiter, defaultTitle }));
  // The year in numbers (running-wrapped.js).
  registerRunningWrapped(app, { query, guard, validTz, refreshBests: async (uid) => (await bests).refresh(uid) });
  const allReady = Promise.all([ready, profileReady, bestsReady, plansReady, togetherReady]);
  // Tests reset user ids between cases, so they reset the per-user write counters too.
  allReady.resetRateLimits = () => { limiterStore.resetAll(); inviteStore.resetAll(); profileReady.resetRateLimits(); };
  return allReady;
}

module.exports = { registerRunning, _test: { parseLatLngs, pathLength, thin, validTz } };
