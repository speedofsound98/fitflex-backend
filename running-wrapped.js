// running-wrapped.js — the numbers behind a member's year in running ("Wrapped"). The video itself is made in
// the member's browser (frontend: src/wrapped/). Works for any year, so nothing here changes each December.
//   GET /api/running/wrapped/:year?tz=Asia/Jerusalem
// Own data only, and no places: the video is made to be posted, and a track can show where someone lives.

const FIRST_YEAR = 2000;
const DAY_MS = 864e5;
const RACES = ['5k', '10k', 'hm', 'fm'];

// Sorted 'YYYY-MM-DD' days → the longest run of days in a row, and of weeks (Monday to Sunday) in a row.
function streaks(days) {
  const longest = (list) => {
    let best = 0, n = 0, prev = null;
    for (const x of list) {
      if (x === prev) continue;
      n = x - 1 === prev ? n + 1 : 1;
      prev = x;
      best = Math.max(best, n);
    }
    return best;
  };
  const day = days.map(d => Date.parse(`${d}T00:00:00Z`) / DAY_MS);
  return { days: longest(day), weeks: longest(day.map(d => Math.floor((d + 3) / 7))) };   // day 0 was a Thursday
}

function registerRunningWrapped(app, { query, guard, validTz, refreshBests }) {
  app.get('/api/running/wrapped/:year', guard, async (req, res) => {
    const uid = req.user.id;
    const tz = validTz(req.query.tz) ? req.query.tz : 'UTC';
    const year = /^\d{4}$/.test(req.params.year) ? Number(req.params.year) : 0;
    const thisYear = Number(new Intl.DateTimeFormat('en', { timeZone: tz, year: 'numeric' }).format(new Date()));
    if (year < FIRST_YEAR || year > thisYear) return res.status(404).json({ error: 'No such year' });
    try {
      await refreshBests(uid);
      const runs = (await query(
        `SELECT id, distance_m, duration_s, COALESCE(elevation_gain_m, 0) AS up,
                to_char(started_at AT TIME ZONE $2, 'YYYY-MM-DD') AS day,
                extract(month  FROM started_at AT TIME ZONE $2)::int  AS month,
                extract(isodow FROM started_at AT TIME ZONE $2)::int  AS weekday,
                extract(hour   FROM started_at AT TIME ZONE $2)::int  AS hour
           FROM run_activities
          WHERE user_id = $1
            AND started_at >= make_timestamptz($3, 1, 1, 0, 0, 0, $2) AND started_at < make_timestamptz($3 + 1, 1, 1, 0, 0, 0, $2)
          ORDER BY started_at, id`,
        [uid, tz, year]
      )).rows;
      const before = await query(
        `SELECT COALESCE(SUM(distance_m), 0) AS m FROM run_activities
          WHERE user_id = $1
            AND started_at >= make_timestamptz($3 - 1, 1, 1, 0, 0, 0, $2) AND started_at < make_timestamptz($3, 1, 1, 0, 0, 0, $2)`,
        [uid, tz, year]
      );
      const bests = await query(
        `SELECT DISTINCT ON (b.distance_key) b.distance_key AS key, b.time_s, to_char(a.started_at AT TIME ZONE $2, 'YYYY-MM-DD') AS day
           FROM run_best_efforts b JOIN run_activities a ON a.id = b.activity_id
          WHERE b.user_id = $1 AND b.distance_key = ANY($4)
            AND a.started_at >= make_timestamptz($3, 1, 1, 0, 0, 0, $2) AND a.started_at < make_timestamptz($3 + 1, 1, 1, 0, 0, 0, $2)
          ORDER BY b.distance_key, b.time_s, a.started_at`,
        [uid, tz, year, RACES]
      );
      // People who said yes to having run with me, most runs first. First name only: it can end up in a public video.
      const partners = await query(
        `SELECT split_part(btrim(u.name), ' ', 1) AS name, COUNT(*)::int AS runs
           FROM run_group_members me
           JOIN run_activities a ON a.id = me.run_id
           JOIN run_group_members o ON o.group_id = me.group_id AND o.user_id <> me.user_id AND o.status = 'accepted'
           JOIN users u ON u.id = o.user_id
          WHERE me.user_id = $1 AND me.status = 'accepted'
            AND a.started_at >= make_timestamptz($3, 1, 1, 0, 0, 0, $2) AND a.started_at < make_timestamptz($3 + 1, 1, 1, 0, 0, 0, $2)
          GROUP BY u.id ORDER BY runs DESC, u.id`,
        [uid, tz, year]
      );
      const together = await query(
        `SELECT COUNT(*)::int AS n FROM run_group_members me JOIN run_activities a ON a.id = me.run_id
          WHERE me.user_id = $1
            AND a.started_at >= make_timestamptz($3, 1, 1, 0, 0, 0, $2) AND a.started_at < make_timestamptz($3 + 1, 1, 1, 0, 0, 0, $2)
            AND EXISTS (SELECT 1 FROM run_group_members o WHERE o.group_id = me.group_id AND o.user_id <> me.user_id AND o.status = 'accepted')`,
        [uid, tz, year]
      );

      const sum = (f) => runs.reduce((n, r) => n + f(r), 0);
      const tally = (size, at, add) => { const out = new Array(size).fill(0); for (const r of runs) out[at(r)] += add(r); return out; };
      const days = [...new Set(runs.map(r => r.day))];
      const longest = runs.reduce((a, r) => (!a || r.distance_m > a.distance_m ? r : a), null);
      const streak = streaks(days);
      res.json({
        year, sport: 'running', complete: year < thisYear,
        runs: runs.length,
        distance_m: sum(r => r.distance_m),
        duration_s: sum(r => r.duration_s),
        elevation_gain_m: sum(r => r.up),
        active_days: days.length,
        days,
        streak_days: streak.days,
        streak_weeks: streak.weeks,
        months_m: tally(12, r => r.month - 1, r => r.distance_m),
        weekday_runs: tally(7, r => r.weekday - 1, () => 1),       // 0 = Monday
        hour_runs: tally(24, r => r.hour, () => 1),
        longest: longest && { distance_m: longest.distance_m, duration_s: longest.duration_s, day: longest.day },
        bests: RACES.map(k => bests.rows.find(b => b.key === k)).filter(Boolean),
        previous_m: Number(before.rows[0].m),
        together: { runs: together.rows[0].n, partner: partners.rows[0] || null },
      });
    } catch (e) {
      console.error('[running] wrapped error:', e.message);
      res.status(500).json({ error: 'Server error' });
    }
  });
}

module.exports = { registerRunningWrapped, _test: { streaks } };
