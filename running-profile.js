// running-profile.js — what we learn from a member's own runs, for route suggestions:
//   GET /api/running/profile        habits: usual distances (overall and per weekday), pace,
//                                   climbing per km, how often runs are loops, recent long runs
//   GET /api/running/heat?lat&lng   a private heatmap near a point: ~28 m cells with how many of
//                                   your runs passed through each
// Both are the member's own data only: never shown to other runners, whatever their visibility.
// The heatmap is precomputed into run_heat and rebuilt lazily when the member's runs change.
// Mounted from running.js.

const { rateLimit, MemoryStore } = require('express-rate-limit');

// Fixed-degree grid: ~28 m × ~28 m around latitude 32 (narrower east-west further from the equator).
const CELL_LAT = 0.00025;
const CELL_LNG = 0.0003;
const GAP_M = 400;              // a jump longer than this is a GPS gap: don't paint a line across it
const MAX_CELLS = 500000;       // per member; a lifetime of running in one city is far below this
const MAX_RADIUS_M = 15000;
const MAX_HEAT_ROWS = 40000;
const LOOP_M = 250;             // a run that ends within this of its start is a loop
const BATCH = 200;

const cellOf = (lat, lng) => [Math.floor(lat / CELL_LAT), Math.floor(lng / CELL_LNG)];

function haversine([lat1, lng1], [lat2, lng2]) {
  const R = 6371008.8, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// The distinct cells one run passes through (segments are sampled every ~10 m, gaps skipped).
function runCells(geometry) {
  const cells = new Set();
  if (!Array.isArray(geometry)) return cells;
  const valid = (p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]);
  let prev = null;
  for (const p of geometry) {
    if (!valid(p)) continue;
    if (prev) {
      const d = haversine(prev, p);
      if (d <= GAP_M) {
        const steps = Math.ceil(d / 10);
        for (let s = 1; s < steps; s++) {
          const f = s / steps;
          cells.add(cellOf(prev[0] + (p[0] - prev[0]) * f, prev[1] + (p[1] - prev[1]) * f).join(','));
        }
      }
    }
    cells.add(cellOf(p[0], p[1]).join(','));
    prev = p;
  }
  return cells;
}

function isLoop(geometry) {
  if (!Array.isArray(geometry) || geometry.length < 2) return null;
  return haversine(geometry[0], geometry[geometry.length - 1]) <= LOOP_M;
}

function registerRunningProfile(app, { query, guard, validTz }) {
  const ready = query(`
    CREATE TABLE IF NOT EXISTS run_heat (
      user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      gen      INTEGER NOT NULL,
      cy       INTEGER NOT NULL,
      cx       INTEGER NOT NULL,
      runs     INTEGER NOT NULL,
      last_at  TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (user_id, gen, cy, cx)
    )`)
    .then(() => query(`
      CREATE TABLE IF NOT EXISTS run_heat_state (
        user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        gen         INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        runs        INTEGER NOT NULL,
        loops       INTEGER NOT NULL,
        built_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`))
    .catch(e => console.error('[running-profile] table init error:', e.message));

  // Building the heatmap reads every run's track: limit how often a member can trigger it.
  const limiterStore = new MemoryStore();
  const heatLimiter = rateLimit({
    store: limiterStore,
    windowMs: 60 * 1000, limit: 30, keyGenerator: (req) => `heat:${req.user.id}`,
    standardHeaders: true, legacyHeaders: false, validate: { keyGeneratorIpFallback: false },
    message: { error: 'Too many requests. Try again in a minute.' },
  });

  // Changes whenever a run is added, deleted or upgraded with richer data (data_score, distance).
  async function fingerprint(userId) {
    const r = await query(
      `SELECT COUNT(*)::int AS n, COALESCE(MAX(id), 0)::int AS max_id,
              COALESCE(SUM(data_score), 0)::bigint AS score, COALESCE(SUM(distance_m), 0)::bigint AS dist,
              COUNT(geometry)::int AS gps
         FROM run_activities WHERE user_id = $1`, [userId]);
    const x = r.rows[0];
    return `${x.n}:${x.max_id}:${x.score}:${x.dist}:${x.gps}`;
  }

  async function build(userId, fp) {
    const counts = new Map(); // "cy,cx" → [runs, last_at ms]
    let afterId = 0, runs = 0, loops = 0;
    for (;;) {
      const r = await query(
        `SELECT id, started_at, geometry FROM run_activities
          WHERE user_id = $1 AND geometry IS NOT NULL AND id > $2 ORDER BY id LIMIT $3`,
        [userId, afterId, BATCH]);
      if (!r.rows.length) break;
      for (const a of r.rows) {
        afterId = a.id;
        const at = new Date(a.started_at).getTime();
        runs++;
        if (isLoop(a.geometry)) loops++;
        for (const k of runCells(a.geometry)) {
          const c = counts.get(k);
          if (c) { c[0]++; if (at > c[1]) c[1] = at; } else if (counts.size < MAX_CELLS) counts.set(k, [1, at]);
        }
      }
    }
    const prev = await query(`SELECT gen FROM run_heat_state WHERE user_id = $1`, [userId]);
    const gen = (prev.rows[0]?.gen ?? 0) + 1;
    // Write the new generation, switch to it, then drop the old one: readers never see half a map.
    const entries = [...counts];
    for (let i = 0; i < entries.length; i += 5000) {
      const chunk = entries.slice(i, i + 5000);
      await query(
        `INSERT INTO run_heat (user_id, gen, cy, cx, runs, last_at)
         SELECT $1, $2, t.cy, t.cx, t.runs, to_timestamp(t.ms / 1000.0)
           FROM unnest($3::int[], $4::int[], $5::int[], $6::float8[]) AS t(cy, cx, runs, ms)`,
        [userId, gen,
          chunk.map(([k]) => Number(k.split(',')[0])), chunk.map(([k]) => Number(k.split(',')[1])),
          chunk.map(([, v]) => v[0]), chunk.map(([, v]) => v[1])]);
    }
    await query(
      `INSERT INTO run_heat_state (user_id, gen, fingerprint, runs, loops, built_at) VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (user_id) DO UPDATE SET gen = EXCLUDED.gen, fingerprint = EXCLUDED.fingerprint,
         runs = EXCLUDED.runs, loops = EXCLUDED.loops, built_at = NOW()`,
      [userId, gen, fp, runs, loops]);
    await query(`DELETE FROM run_heat WHERE user_id = $1 AND gen <> $2`, [userId, gen]);
    return { gen, runs, loops };
  }

  // One build at a time per member; concurrent requests share it.
  const building = new Map();
  async function heatState(userId) {
    const fp = await fingerprint(userId);
    const s = await query(`SELECT gen, fingerprint, runs, loops FROM run_heat_state WHERE user_id = $1`, [userId]);
    if (s.rows[0]?.fingerprint === fp) return s.rows[0];
    if (!building.has(userId)) {
      building.set(userId, build(userId, fp).finally(() => building.delete(userId)));
    }
    return building.get(userId);
  }

  app.get('/api/running/heat', guard, heatLimiter, async (req, res) => {
    const lat = Number(req.query.lat), lng = Number(req.query.lng);
    const radius = Math.min(Math.max(Number(req.query.radius_m) || 5000, 500), MAX_RADIUS_M);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85 || Math.abs(lng) > 180) {
      return res.status(400).json({ error: 'lat and lng are required' });
    }
    try {
      await ready;
      const st = await heatState(req.user.id);
      const dy = Math.ceil(radius / 111320 / CELL_LAT);
      const dx = Math.ceil(radius / (111320 * Math.cos(lat * Math.PI / 180)) / CELL_LNG);
      const [cy, cx] = cellOf(lat, lng);
      const r = await query(
        `SELECT cy, cx, runs FROM run_heat
          WHERE user_id = $1 AND gen = $2 AND cy BETWEEN $3 AND $4 AND cx BETWEEN $5 AND $6
          ORDER BY runs DESC LIMIT $7`,
        [req.user.id, st.gen, cy - dy, cy + dy, cx - dx, cx + dx, MAX_HEAT_ROWS]);
      res.json({
        cell: { lat: CELL_LAT, lng: CELL_LNG },
        runs_with_gps: st.runs,
        cells: r.rows.map(c => [c.cy, c.cx, c.runs]),
        truncated: r.rows.length === MAX_HEAT_ROWS,
      });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  app.get('/api/running/profile', guard, heatLimiter, async (req, res) => {
    const tz = validTz(req.query.tz) ? req.query.tz : 'UTC';
    try {
      await ready;
      const uid = req.user.id;
      // Habits from the last 180 days, or from everything when there's too little recent running.
      const recent = await query(
        `SELECT COUNT(*)::int AS n FROM run_activities WHERE user_id = $1 AND started_at > NOW() - INTERVAL '180 days'`, [uid]);
      const days = recent.rows[0].n >= 10 ? 180 : 36500;
      const d = await query(
        `SELECT COUNT(*)::int AS runs,
                percentile_cont(0.25) WITHIN GROUP (ORDER BY distance_m) AS p25,
                percentile_cont(0.5)  WITHIN GROUP (ORDER BY distance_m) AS p50,
                percentile_cont(0.75) WITHIN GROUP (ORDER BY distance_m) AS p75,
                percentile_cont(0.5)  WITHIN GROUP (ORDER BY elevation_gain_m * 1000.0 / distance_m)
                  FILTER (WHERE elevation_gain_m IS NOT NULL AND distance_m >= 1000) AS gain_per_km,
                SUM(duration_s) FILTER (WHERE distance_m >= 1000)::float8 AS secs,
                SUM(distance_m) FILTER (WHERE distance_m >= 1000)::float8 AS metres
           FROM run_activities WHERE user_id = $1 AND started_at > NOW() - make_interval(days => $2)`,
        [uid, days]);
      const w = await query(
        `SELECT EXTRACT(ISODOW FROM started_at AT TIME ZONE $3)::int AS dow, COUNT(*)::int AS runs,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY distance_m) AS p50
           FROM run_activities WHERE user_id = $1 AND started_at > NOW() - make_interval(days => $2)
          GROUP BY 1 ORDER BY 1`,
        [uid, days, tz]);
      const long = await query(
        `SELECT MAX(distance_m) FILTER (WHERE started_at > NOW() - INTERVAL '28 days')::int AS last_4w,
                MAX(distance_m) FILTER (WHERE started_at <= NOW() - INTERVAL '28 days'
                                          AND started_at > NOW() - INTERVAL '56 days')::int AS prev_4w
           FROM run_activities WHERE user_id = $1`, [uid]);
      const st = await heatState(uid);
      const x = d.rows[0];
      const round = (v) => (v === null || v === undefined ? null : Math.round(Number(v)));
      res.json({
        profile: {
          window_days: days === 180 ? 180 : null,
          runs: x.runs,
          distance_m: { p25: round(x.p25), p50: round(x.p50), p75: round(x.p75) },
          by_weekday: w.rows.map(r => ({ dow: r.dow, runs: r.runs, p50_m: round(r.p50) })),
          pace_s_per_km: x.metres ? Math.round(x.secs / x.metres * 1000) : null,
          gain_per_km_m: x.gain_per_km === null ? null : Math.round(Number(x.gain_per_km) * 10) / 10,
          loop_share: st.runs ? Math.round(st.loops / st.runs * 100) / 100 : null,
          runs_with_gps: st.runs,
          longest_m: { last_4_weeks: long.rows[0].last_4w, previous_4_weeks: long.rows[0].prev_4w },
        },
      });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  ready.resetRateLimits = () => limiterStore.resetAll();
  return ready;
}

module.exports = { registerRunningProfile, _test: { runCells, cellOf, isLoop, CELL_LAT, CELL_LNG } };
