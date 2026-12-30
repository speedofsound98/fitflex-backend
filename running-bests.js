// running-bests.js — best efforts (Strava's "Statistics"): the fastest time for each standard
// distance inside any of a member's runs, year-to-date and all time, plus period totals.
//   GET /api/running/bests?tz=Asia/Jerusalem
// The member's own data only. Efforts are found in each run's time/distance streams (the fastest
// stretch of 1 km inside a 10 km run counts as a 1 km effort); a run without streams counts only
// as a whole, when its distance is the standard distance (up to 3% longer).
// Efforts are precomputed into run_best_efforts and recomputed lazily for runs that changed.
// Mounted from running.js.

const DISTANCES = [
  { key: '400m', m: 400 },
  { key: '1k', m: 1000 },
  { key: '1mi', m: 1609.344 },
  { key: '5k', m: 5000 },
  { key: '10k', m: 10000 },
  { key: '15k', m: 15000 },
  { key: '20k', m: 20000 },
  { key: 'hm', m: 21097.5 },
  { key: 'fm', m: 42195 },
];
// Bump when the way efforts are found changes: every run is then recomputed once.
const VERSION = 1;
const BATCH = 100;
const MAX_BATCHES = 200;          // per request; a lifetime of runs is far below 20,000
const GLITCH_MPS = 11;            // faster than this between two samples is a GPS jump, not running
const STOP_MPS = 0.5;             // slower than this for STOP_S or longer is standing still: the clock stops
const STOP_S = 10;                // (a watch often logs the same distance for a second while you run)
const WHOLE_RUN_SLACK = 1.03;
const TOP = 3;

// One run's streams → { key: seconds } for each distance it contains. t (s, elapsed, never going
// back) and d (m, cumulative) are parallel; null samples are skipped. Times are moving time, like
// the run's own time: a stop (a traffic light, a pause) doesn't count. A GPS jump splits the run
// into stretches, and no effort spans a jump.
function bestEfforts(t, d) {
  const out = {};
  if (!Array.isArray(t) || !Array.isArray(d)) return out;
  const pts = [];
  for (let i = 0; i < Math.min(t.length, d.length); i++) {
    const ti = t[i], di = d[i];
    if (!Number.isFinite(ti) || !Number.isFinite(di)) continue;
    const prev = pts[pts.length - 1];
    if (prev && (ti < prev[0] || di < prev[1])) continue;          // out of order: drop the sample
    pts.push([ti, di]);
  }
  // Moving clock: a run of slow steps lasting STOP_S or more is a stop and adds nothing; shorter
  // ones count. Each point becomes [moving s, m]; stretches are split at glitches.
  const moving = new Array(pts.length).fill(0);
  let clock = 0;
  for (let i = 1; i < pts.length;) {
    const slow = (k) => { const dt = pts[k][0] - pts[k - 1][0]; return dt > 0 && (pts[k][1] - pts[k - 1][1]) / dt < STOP_MPS; };
    if (!slow(i)) { clock += Math.max(0, pts[i][0] - pts[i - 1][0]); moving[i++] = clock; continue; }
    let j = i;
    while (j < pts.length && slow(j)) j++;          // steps i … j-1 are slow
    const span = pts[j - 1][0] - pts[i - 1][0];
    for (let k = i; k < j; k++) {
      if (span < STOP_S) clock += pts[k][0] - pts[k - 1][0];
      moving[k] = clock;
    }
    i = j;
  }
  const stretches = [];
  let cur = [];
  for (let i = 0; i < pts.length; i++) {
    if (i) {
      const dt = pts[i][0] - pts[i - 1][0], dd = pts[i][1] - pts[i - 1][1];
      if (dd > 0 && (dt <= 0 || dd / dt > GLITCH_MPS)) { stretches.push(cur); cur = []; }
    }
    cur.push([moving[i], pts[i][1]]);
  }
  stretches.push(cur);

  for (const s of stretches) {
    if (s.length < 2) continue;
    const total = s[s.length - 1][1] - s[0][1];
    for (const { key, m } of DISTANCES) {
      if (total < m) continue;
      // From each sample, the first sample at least m further on; the end time is interpolated
      // inside that last step, so a coarse stream doesn't round every effort up.
      let j = 1, best = Infinity;
      for (let i = 0; i < s.length - 1; i++) {
        const target = s[i][1] + m;
        if (j <= i) j = i + 1;
        while (j < s.length && s[j][1] < target) j++;
        if (j >= s.length) break;
        const [t0, d0] = s[j - 1], [t1, d1] = s[j];
        const tEnd = d1 > d0 ? t0 + (t1 - t0) * (target - d0) / (d1 - d0) : t1;
        const time = tEnd - s[i][0];
        if (time > 0 && time < best) best = time;
      }
      if (best < Infinity && (out[key] === undefined || best < out[key])) out[key] = Math.round(best);
    }
  }
  return out;
}

// A run without streams: only its whole distance, at its average pace.
function wholeRunEfforts(distanceM, durationS) {
  const out = {};
  for (const { key, m } of DISTANCES) {
    if (distanceM >= m && distanceM <= m * WHOLE_RUN_SLACK && distanceM / durationS <= GLITCH_MPS) {
      out[key] = Math.round(durationS * m / distanceM);
    }
  }
  return out;
}

function effortsFor(run) {
  const fromStreams = bestEfforts(run.t, run.d);
  return Object.keys(fromStreams).length ? fromStreams : wholeRunEfforts(Number(run.distance_m), Number(run.duration_s));
}

function registerRunningBests(app, { query, guard, validTz }) {
  const ready = query(`
    CREATE TABLE IF NOT EXISTS run_best_efforts (
      activity_id  INTEGER NOT NULL REFERENCES run_activities(id) ON DELETE CASCADE,
      user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      distance_key TEXT NOT NULL,
      time_s       INTEGER NOT NULL CHECK (time_s > 0),
      PRIMARY KEY (activity_id, distance_key)
    )`)
    .then(() => query(`CREATE INDEX IF NOT EXISTS idx_run_best_efforts_user ON run_best_efforts(user_id, distance_key, time_s)`))
    // Which version of each run the efforts were computed from (see stale() below).
    .then(() => query(`
      CREATE TABLE IF NOT EXISTS run_effort_state (
        activity_id INTEGER PRIMARY KEY REFERENCES run_activities(id) ON DELETE CASCADE,
        key         TEXT NOT NULL
      )`))
    .catch(e => console.error('[running] best efforts init error:', e.message));

  // Recompute efforts for the member's runs that are new or changed since last time: a run's key
  // changes when its distance, time or data (a richer copy replacing it) changes.
  async function refresh(userId) {
    for (let n = 0; n < MAX_BATCHES; n++) {
      const r = await query(
        `SELECT a.id, a.distance_m, a.duration_s, a.details->'streams'->'t' AS t, a.details->'streams'->'d' AS d,
                $2 || ':' || a.distance_m || ':' || a.duration_s || ':' || a.data_score AS key
           FROM run_activities a LEFT JOIN run_effort_state s ON s.activity_id = a.id
          WHERE a.user_id = $1
            AND s.key IS DISTINCT FROM ($2 || ':' || a.distance_m || ':' || a.duration_s || ':' || a.data_score)
          ORDER BY a.id LIMIT $3`,
        [userId, `v${VERSION}`, BATCH]);
      if (!r.rows.length) return;
      for (const run of r.rows) {
        const efforts = effortsFor(run);
        const keys = Object.keys(efforts);
        await query('DELETE FROM run_best_efforts WHERE activity_id = $1', [run.id]);
        if (keys.length) {
          await query(
            `INSERT INTO run_best_efforts (activity_id, user_id, distance_key, time_s)
             SELECT $1, $2, k, s FROM unnest($3::text[], $4::int[]) AS e(k, s)
             ON CONFLICT (activity_id, distance_key) DO UPDATE SET time_s = EXCLUDED.time_s`,
            [run.id, userId, keys, keys.map(k => efforts[k])]);
        }
        await query(
          `INSERT INTO run_effort_state (activity_id, key) VALUES ($1, $2)
           ON CONFLICT (activity_id) DO UPDATE SET key = EXCLUDED.key`, [run.id, run.key]);
      }
    }
  }

  app.get('/api/running/bests', guard, async (req, res) => {
    const tz = validTz(req.query.tz) ? req.query.tz : 'UTC';
    const uid = req.user.id;
    try {
      await ready;
      await refresh(uid);
      // The top 3 per distance, all time and since 1 January (in the member's time zone).
      const efforts = await query(
        `WITH e AS (
           SELECT b.distance_key, b.time_s, a.id AS activity_id, a.title, a.started_at,
                  a.started_at AT TIME ZONE $2 >= date_trunc('year', now() AT TIME ZONE $2) AS this_year
             FROM run_best_efforts b JOIN run_activities a ON a.id = b.activity_id
            WHERE b.user_id = $1),
         ranked AS (
           SELECT e.*, ROW_NUMBER() OVER (PARTITION BY distance_key ORDER BY time_s, started_at, activity_id) AS all_rank,
                  CASE WHEN this_year THEN ROW_NUMBER() OVER (PARTITION BY distance_key, this_year ORDER BY time_s, started_at, activity_id) END AS ytd_rank
             FROM e)
         SELECT * FROM ranked WHERE all_rank <= $3 OR ytd_rank <= $3
          ORDER BY distance_key, time_s, started_at, activity_id`,
        [uid, tz, TOP]);
      const totals = await query(
        `SELECT
           COUNT(*) FILTER (WHERE y)                                AS ytd_runs,
           COALESCE(SUM(distance_m) FILTER (WHERE y), 0)            AS ytd_m,
           COALESCE(SUM(duration_s) FILTER (WHERE y), 0)            AS ytd_s,
           COALESCE(SUM(elevation_gain_m) FILTER (WHERE y), 0)      AS ytd_up,
           COUNT(*)                                                 AS all_runs,
           COALESCE(SUM(distance_m), 0)                             AS all_m,
           COALESCE(SUM(duration_s), 0)                             AS all_s,
           COALESCE(SUM(elevation_gain_m), 0)                       AS all_up,
           (ARRAY_AGG(id ORDER BY distance_m DESC, started_at) FILTER (WHERE y))[1] AS ytd_longest_id,
           MAX(distance_m) FILTER (WHERE y)                         AS ytd_longest_m,
           (ARRAY_AGG(id ORDER BY distance_m DESC, started_at))[1]  AS all_longest_id,
           MAX(distance_m)                                          AS all_longest_m
         FROM (SELECT *, started_at AT TIME ZONE $2 >= date_trunc('year', now() AT TIME ZONE $2) AS y
                 FROM run_activities WHERE user_id = $1) a`,
        [uid, tz]);

      const shape = (row) => ({ activity_id: row.activity_id, title: row.title, started_at: row.started_at, time_s: row.time_s });
      const distances = DISTANCES.map(({ key, m }) => {
        const rows = efforts.rows.filter(r => r.distance_key === key);
        return {
          key,
          meters: m,
          all_time: rows.filter(r => Number(r.all_rank) <= TOP).sort((a, b) => a.all_rank - b.all_rank).map(shape),
          ytd: rows.filter(r => r.ytd_rank != null && Number(r.ytd_rank) <= TOP).sort((a, b) => a.ytd_rank - b.ytd_rank).map(shape),
        };
      });
      const t = totals.rows[0];
      const period = (p) => ({
        runs: Number(t[`${p}_runs`]),
        distance_m: Number(t[`${p}_m`]),
        duration_s: Number(t[`${p}_s`]),
        elevation_gain_m: Number(t[`${p}_up`]),
        longest: t[`${p}_longest_id`] == null ? null : { activity_id: t[`${p}_longest_id`], distance_m: Number(t[`${p}_longest_m`]) },
      });
      res.json({ tz, year: Number(new Intl.DateTimeFormat('en', { timeZone: tz, year: 'numeric' }).format(new Date())), distances, totals: { ytd: period('ytd'), all: period('all') } });
    } catch (e) {
      console.error('[running] bests error:', e.message);
      res.status(500).json({ error: 'Server error' });
    }
  });

  // Other yearly numbers (running-wrapped.js) read the efforts too, and need them up to date.
  return { ready, refresh: async (uid) => { await ready; await refresh(uid); } };
}

module.exports = { registerRunningBests, _test: { bestEfforts, wholeRunEfforts, DISTANCES } };
