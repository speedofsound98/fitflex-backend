// garmin/ingest.js — NormalizedActivity[] → run_activities. Provider-agnostic and idempotent.
//
// NormalizedActivity: { external_id, provider, sport, started_at, distance_m, duration_s,
//                       elevation_gain_m, geometry, raw_ref, title? }
//   external_id: 'garmin:<activityId>' (the same for both providers, so they dedupe), or null for files
//   provider:    'personal' | 'business' | 'file'
//   title:       Garmin's activity name (providers map it here) or a file's track name; when absent the
//                title is "Morning Run" etc. by the runner's local hour (options.tz), else UTC
//
// Dedupe, in order:
//   1. same (user_id, external_id) → skip (a unique index backs this up)
//   2. a run starting within ±60 s with distance within ±2 % → skip; if the incoming activity has an
//      external_id and the existing row has none (e.g. it came from a file), the row adopts it so the
//      next provider sync matches on step 1.
// Existing rows are never overwritten: the user may have edited the title or notes.

const { parseLatLngs, validTz } = require('../running')._test;
const { RUNNING_SPORTS } = require('./fit');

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
    },
  };
}

// db = { query, withTransaction }. Each activity's duplicate check + insert runs in one
// transaction holding a per-user advisory lock, so concurrent imports (double-click, two tabs,
// file import racing a Garmin sync) can't both pass the near-duplicate check. File rows have
// external_id NULL, so the unique index alone can't catch those.
async function ingestActivities(db, userId, activities, { tz } = {}) {
  if (!db || typeof db.withTransaction !== 'function') throw new Error('ingestActivities needs { query, withTransaction }');
  const result = { inserted: 0, duplicates: 0, skipped: 0, distance_m: 0, ids: [] };
  for (const a of activities) {
    const { row, skip } = validate(a, { tz });
    if (skip) { result.skipped++; continue; }
    const outcome = await db.withTransaction(async (client) => {
      // Two-int form: (namespace, user). Released automatically at COMMIT/ROLLBACK.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('fitflex.run_ingest'), $1)`, [userId]);

      if (row.external_id) {
        const hit = await client.query(`SELECT id FROM run_activities WHERE user_id=$1 AND external_id=$2`, [userId, row.external_id]);
        if (hit.rows[0]) return { dup: true };
      }

      const near = await client.query(
        `SELECT id, external_id FROM run_activities
          WHERE user_id=$1
            AND started_at BETWEEN $2::timestamptz - interval '60 seconds' AND $2::timestamptz + interval '60 seconds'
            AND distance_m BETWEEN $3::float8 * 0.98 AND $3::float8 * 1.02
          ORDER BY abs(extract(epoch FROM started_at - $2::timestamptz)) LIMIT 1`,
        [userId, row.started_at, row.distance_m]
      );
      if (near.rows[0]) {
        if (row.external_id && !near.rows[0].external_id) {
          await client.query(`UPDATE run_activities SET external_id=$3 WHERE id=$1 AND user_id=$2 AND external_id IS NULL`,
            [near.rows[0].id, userId, row.external_id]);
        }
        return { dup: true };
      }

      const ins = await client.query(
        `INSERT INTO run_activities (user_id, title, started_at, distance_m, duration_s, elevation_gain_m, source, geometry, external_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (user_id, external_id) DO NOTHING
         RETURNING id`,
        [userId, row.title, row.started_at, row.distance_m, row.duration_s, row.elevation_gain_m, row.source,
          row.geometry ? JSON.stringify(row.geometry) : null, row.external_id]
      );
      return ins.rows[0] ? { id: ins.rows[0].id } : { dup: true };
    });
    if (outcome.id) { result.inserted++; result.distance_m += row.distance_m; result.ids.push(outcome.id); } else result.duplicates++;
  }
  return result;
}

module.exports = { ingestActivities, validate, EXTERNAL_ID_RE };
