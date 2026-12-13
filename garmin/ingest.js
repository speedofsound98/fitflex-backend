// garmin/ingest.js — NormalizedActivity[] → run_activities. Provider-agnostic and idempotent.
//
// NormalizedActivity: { external_id, provider, sport, started_at, distance_m, duration_s,
//                       elevation_gain_m, geometry, raw_ref, title? }
//   external_id: 'garmin:<activityId>' (the same for both providers, so they dedupe), or null for files
//   provider:    'personal' | 'business' | 'file'
//   title:       Garmin's activity name (providers map it here) or a file's track name; when absent the
//                title is "Morning Run" etc. by the runner's local hour (options.tz), else UTC
//
// One run, one row. An incoming activity is "the same run" as an existing row when:
//   1. they share an external_id (a unique index backs this up), or
//   2. their time windows [start, start + duration] overlap by ≥ 50 % of the shorter one
//      (you can't do two runs at once: catches FIT vs GPX vs TCX of one run, a provider sync of a
//      run you already imported, and a run you logged by hand), or
//   3. they start within ±60 s with distance within ±2 % (the original rule; kept as a backstop).
// Then the copy with MORE DATA wins (garmin/details.js dataScore: GPS, heart rate, streams, laps,
// format …; a manual entry scores 0). If the incoming copy scores higher, the existing row is
// UPGRADED IN PLACE: same id, and the member's own title (title_custom), notes and route are kept.
// Otherwise the incoming copy is dropped as a duplicate (the row still adopts a missing external_id,
// so the next provider sync matches on step 1).

const { parseLatLngs, validTz } = require('../running')._test;
const { RUNNING_SPORTS } = require('./fit');
const { cleanDetails, dataScore } = require('./details');

const DAY_MS = 864e5;
const EXTERNAL_ID_RE = /^garmin:[A-Za-z0-9_-]{1,64}$/;

function clampInt(v, min, max) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function partOfDay(iso, tz) {
  let h = new Date(iso).getUTCHours();
  if (tz && validTz(tz)) {
    h = Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(new Date(iso)));
  }
  return h < 5 ? 'Night' : h < 12 ? 'Morning' : h < 17 ? 'Afternoon' : h < 21 ? 'Evening' : 'Night';
}

const SPORT_TITLES = { trail: 'Trail Run', treadmill: 'Treadmill Run', track: 'Track Run', virtual_run: 'Virtual Run' };

// Returns a clean row, or { skip: reason }. Never trusts a number from outside.
function validate(a, { tz } = {}) {
  if (!a || typeof a !== 'object') return { skip: 'invalid' };
  if (!RUNNING_SPORTS.includes(a.sport)) return { skip: 'not_running' };
  const started = new Date(a.started_at);
  if (Number.isNaN(started.getTime())) return { skip: 'invalid' };
  if (started.getTime() > Date.now() + DAY_MS || started.getUTCFullYear() < 1990) return { skip: 'invalid' };
  const distance = clampInt(a.distance_m, 1, 1000000);
  const duration = clampInt(a.duration_s, 1, 7 * 86400);
  if (!distance || !duration) return { skip: 'invalid' };
  let externalId = null;
  if (a.external_id != null) {
    if (typeof a.external_id !== 'string' || !EXTERNAL_ID_RE.test(a.external_id)) return { skip: 'invalid' };
    externalId = a.external_id;
  }
  const geometry = a.geometry ? parseLatLngs(a.geometry) : null; // ≤ 10k points, rounded; malformed → none
  const details = cleanDetails(a.details);                         // every number clamped, arrays capped
  if (details && a.provider && a.provider !== 'file' && !details.format) details.format = 'api';
  const iso = started.toISOString();
  const title = typeof a.title === 'string' && a.title.trim()
    ? a.title.trim().slice(0, 120)
    : SPORT_TITLES[a.sport] || `${partOfDay(iso, tz)} Run`;
  return {
    row: {
      external_id: externalId,
      source: a.provider === 'personal' || a.provider === 'business' ? 'garmin' : 'gpx',
      title,
      started_at: iso,
      distance_m: distance,
      duration_s: duration,
      elevation_gain_m: clampInt(a.elevation_gain_m, 0, 20000),
      geometry,
      details,
      data_score: dataScore(details, { geometry }),
    },
  };
}

// db = { query, withTransaction }. Each activity's duplicate check + insert runs in one
// transaction holding a per-user advisory lock, so concurrent imports (double-click, two tabs,
// file import racing a Garmin sync) can't both pass the near-duplicate check. File rows have
// external_id NULL, so the unique index alone can't catch those.
async function ingestActivities(db, userId, activities, { tz } = {}) {
  if (!db || typeof db.withTransaction !== 'function') throw new Error('ingestActivities needs { query, withTransaction }');
  const result = { inserted: 0, upgraded: 0, duplicates: 0, skipped: 0, distance_m: 0, ids: [], upgraded_ids: [] };
  for (const a of activities) {
    const { row, skip } = validate(a, { tz });
    if (skip) { result.skipped++; continue; }
    const outcome = await db.withTransaction(async (client) => {
      // Two-int form: (namespace, user). Released automatically at COMMIT/ROLLBACK.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('fitflex.run_ingest'), $1)`, [userId]);

      // The best-matching existing copy of this run, if any (rules 1-3 above).
      const match = await client.query(
        `SELECT id, external_id, data_score
           FROM run_activities
          WHERE user_id = $1
            AND (($4::text IS NOT NULL AND external_id = $4)
              OR (started_at < $2::timestamptz + make_interval(secs => $5)
                  AND started_at + make_interval(secs => duration_s) > $2::timestamptz
                  AND extract(epoch FROM LEAST(started_at + make_interval(secs => duration_s), $2::timestamptz + make_interval(secs => $5))
                                        - GREATEST(started_at, $2::timestamptz))
                      >= 0.5 * LEAST(duration_s, $5))
              OR (started_at BETWEEN $2::timestamptz - interval '60 seconds' AND $2::timestamptz + interval '60 seconds'
                  AND distance_m BETWEEN $3::float8 * 0.98 AND $3::float8 * 1.02))
          ORDER BY ($4::text IS NOT NULL AND external_id = $4) DESC,
                   abs(extract(epoch FROM started_at - $2::timestamptz))
          LIMIT 1`,
        [userId, row.started_at, row.distance_m, row.external_id, row.duration_s]
      );
      const existing = match.rows[0];
      if (existing) {
        if (row.data_score > existing.data_score) {
          // Richer copy: replace the measured data, keep what the member wrote.
          await client.query(
            `UPDATE run_activities
                SET started_at=$3, distance_m=$4, duration_s=$5, elevation_gain_m=$6, geometry=$7, details=$8,
                    data_score=$9, source=$10, external_id=COALESCE($11, external_id),
                    title = CASE WHEN title_custom THEN title ELSE $12 END
              WHERE id=$1 AND user_id=$2`,
            [existing.id, userId, row.started_at, row.distance_m, row.duration_s, row.elevation_gain_m,
              row.geometry ? JSON.stringify(row.geometry) : null, row.details ? JSON.stringify(row.details) : null,
              row.data_score, row.source, row.external_id, row.title]
          );
          return { upgraded: existing.id };
        }
        if (row.external_id && !existing.external_id) {
          await client.query(`UPDATE run_activities SET external_id=$3 WHERE id=$1 AND user_id=$2 AND external_id IS NULL`,
            [existing.id, userId, row.external_id]);
        }
        return { dup: true };
      }

      const ins = await client.query(
        `INSERT INTO run_activities (user_id, title, started_at, distance_m, duration_s, elevation_gain_m, source, geometry, external_id, details, data_score)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (user_id, external_id) DO NOTHING
         RETURNING id`,
        [userId, row.title, row.started_at, row.distance_m, row.duration_s, row.elevation_gain_m, row.source,
          row.geometry ? JSON.stringify(row.geometry) : null, row.external_id,
          row.details ? JSON.stringify(row.details) : null, row.data_score]
      );
      return ins.rows[0] ? { id: ins.rows[0].id } : { dup: true };
    });
    if (outcome.id) { result.inserted++; result.distance_m += row.distance_m; result.ids.push(outcome.id); }
    else if (outcome.upgraded) { result.upgraded++; result.upgraded_ids.push(outcome.upgraded); }
    else result.duplicates++;
  }
  return result;
}

module.exports = { ingestActivities, validate, EXTERNAL_ID_RE };
