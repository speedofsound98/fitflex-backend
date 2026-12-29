// training-plan.js — members' training plans: named plans, one of them the main one. A plan is weeks of
// sessions; running sessions are ticked by the member's own runs, everything else by hand.
//   GET    /api/running/plans                       my plans (summaries) + main_id
//   POST   /api/running/plans                       create
//   POST   /api/running/plans/parse                 read an Excel/CSV file into drafts (saves nothing)
//   GET    /api/running/plans/:id?tz=               one plan, each session with its result
//   PUT    /api/running/plans/:id                   replace it (needs the rev it was loaded with)
//   DELETE /api/running/plans/:id
//   POST   /api/running/plans/:id/main              make it the main plan
//   PATCH  /api/running/plans/:id/sessions/:sid     { done: bool } or { unlink: <run id> }
//   GET    /api/running/plans/:id/export            .xlsx
// Owner only: every query has user_id, and plans never appear in what other runners see.
//
// The plan's shape: start_date is the first day of week 1 (a Monday or a Sunday; weeks run 7 days from it).
// days[slot] is the usual weekday (0 = Monday) of the slot-th session of a week. A session has a slot, a day
// of its own (an exception for that week), or both; its own day wins.
// Mounted from running.js.
const crypto = require('crypto');
const multer = require('multer');
const { readPlanFile, writePlanFile, RUN_TYPES, OTHER_TYPES } = require('./training-plan-excel');

const MAX_PLANS = 30;
const MAX_WEEKS = 60;
const MAX_SESSIONS = 21;        // per week
const MAX_FILE = 2 * 1024 * 1024;
const DAY_MS = 864e5;
const TYPES = new Set([...RUN_TYPES, ...OTHER_TYPES]);
const RUNS = new Set(RUN_TYPES);

const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const isDay = (d) => Number.isInteger(d) && d >= 0 && d <= 6;
const newId = () => crypto.randomBytes(6).toString('hex');
const utc = (iso) => new Date(`${iso}T00:00:00Z`);

// A number in (0, max], null when empty, undefined when it isn't valid.
function amount(v, max, decimals) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > max) return undefined;
  const f = 10 ** decimals;
  return Math.round(v * f) / f || null;
}

function readSession(s, slots, seen) {
  if (!s || typeof s !== 'object' || !TYPES.has(s.type)) return null;
  const km = amount(s.km, 500, 3), min = amount(s.min, 1440, 0);
  if (km === undefined || min === undefined) return null;
  const slot = s.slot ?? null, day = s.day ?? null;
  if (slot !== null && !(Number.isInteger(slot) && slot >= 0 && slot < slots)) return null;
  if (day !== null && !isDay(day)) return null;
  if (slot === null && day === null) return null;
  let id = typeof s.id === 'string' && /^[A-Za-z0-9]{1,24}$/.test(s.id) ? s.id : newId();
  if (seen.has(id)) id = newId();
  seen.add(id);
  const unlinked = Array.isArray(s.unlinked) ? s.unlinked.filter(n => Number.isInteger(n) && n > 0).slice(-20) : [];
  return {
    id, type: s.type, km: RUNS.has(s.type) ? km : null, min, slot, day, note: text(s.note, 300),
    ...(s.done === true ? { done: true } : {}),
    ...(unlinked.length ? { unlinked } : {}),
  };
}

// The whole plan from a request, rebuilt field by field. → { value } or { error }
function readPlan(body) {
  const b = body && typeof body === 'object' ? body : {};
  const name = text(b.name, 80);
  if (!name) return { error: 'Give the plan a name' };
  const start = typeof b.start_date === 'string' && /^20\d\d-\d\d-\d\d$/.test(b.start_date) ? utc(b.start_date) : null;
  if (!start || Number.isNaN(start.getTime()) || start.toISOString().slice(0, 10) !== b.start_date || start.getUTCDay() > 1) {
    return { error: 'A plan starts on a Monday or a Sunday' };
  }
  if (!Array.isArray(b.days) || !b.days.length || b.days.length > 7 || !b.days.every(isDay)) {
    return { error: 'Choose 1 to 7 usual days' };
  }
  if (!Array.isArray(b.weeks) || !b.weeks.length || b.weeks.length > MAX_WEEKS) {
    return { error: `A plan has 1 to ${MAX_WEEKS} weeks` };
  }
  const seen = new Set();
  const weeks = [];
  for (const w of b.weeks) {
    if (!w || !Array.isArray(w.sessions) || w.sessions.length > MAX_SESSIONS) return { error: 'Invalid week' };
    const sessions = w.sessions.map(s => readSession(s, b.days.length, seen));
    if (sessions.includes(null)) return { error: 'Invalid session' };
    weeks.push({ phase: text(w.phase, 30), note: text(w.note, 300), sessions });
  }
  return { value: { name, start_date: b.start_date, days: b.days, weeks } };
}

function sessionDate(plan, i, s) {
  const start = utc(plan.start_date);
  const first = (start.getUTCDay() + 6) % 7;
  const day = s.day ?? plan.days[s.slot] ?? first;
  return new Date(start.getTime() + (i * 7 + ((day - first + 7) % 7)) * DAY_MS).toISOString().slice(0, 10);
}

// Close enough to be the planned run: within 35%, or 2 km for short ones. No planned distance: any run.
const closeEnough = (km, m) => !km || Math.abs(m / 1000 - km) <= Math.max(2, km * 0.35);

// Adds date and result to every session. A run ticks at most one session: same day, closest distance first.
// result: { by: 'run', run: { id, distance_m } } | { by: 'you' } | null
function withResults(plan, runs) {
  const byDate = new Map();
  for (const r of runs) byDate.set(r.date, [...(byDate.get(r.date) || []), r]);
  const pairs = [];
  const weeks = plan.weeks.map((w, i) => ({
    ...w,
    sessions: w.sessions.map((s) => {
      const out = { ...s, date: sessionDate(plan, i, s), result: s.done ? { by: 'you' } : null };
      if (RUNS.has(s.type)) {
        for (const r of byDate.get(out.date) || []) {
          if (closeEnough(s.km, r.distance_m) && !s.unlinked?.includes(r.id)) {
            pairs.push({ out, r, gap: s.km ? Math.abs(r.distance_m / 1000 - s.km) : 1000 });
          }
        }
      }
      return out;
    }),
  }));
  const used = new Set(), ticked = new Set();
  for (const { out, r } of pairs.sort((a, b) => a.gap - b.gap || a.r.id - b.r.id)) {
    if (used.has(r.id) || ticked.has(out)) continue;
    used.add(r.id);
    ticked.add(out);
    out.result = { by: 'run', run: { id: r.id, distance_m: r.distance_m } };
  }
  return { ...plan, weeks };
}

function registerTrainingPlan(app, { query, guard, writeLimiter, validTz }) {
  const ready = query(`
    CREATE TABLE IF NOT EXISTS training_plans (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name       TEXT NOT NULL,
      start_date DATE NOT NULL,
      days       JSONB NOT NULL,
      weeks      JSONB NOT NULL,
      rev        INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`)
    .then(() => query(`CREATE INDEX IF NOT EXISTS idx_training_plans_user ON training_plans(user_id, id)`))
    // No foreign key: a deleted plan's id just stops matching, and the oldest plan takes over (mainId).
    .then(() => query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS main_plan_id INTEGER`))
    .catch(e => console.error('[training-plan] table init error:', e.message));

  const idOf = (v) => (/^\d{1,9}$/.test(v) && Number(v) > 0 ? Number(v) : null);
  const fail = (res) => res.status(500).json({ error: 'Server error' });
  const missing = (res) => res.status(404).json({ error: 'Plan not found' });

  // The chosen plan if it still exists, else the oldest.
  async function mainId(uid) {
    const r = await query(
      `SELECT p.id FROM training_plans p JOIN users u ON u.id = p.user_id
        WHERE p.user_id = $1 ORDER BY (p.id = u.main_plan_id) DESC NULLS LAST, p.id LIMIT 1`,
      [uid]
    );
    return r.rows[0]?.id ?? null;
  }

  async function load(uid, id) {
    const r = await query(
      `SELECT id, name, to_char(start_date, 'YYYY-MM-DD') AS start_date, days, weeks, rev
         FROM training_plans WHERE id = $1 AND user_id = $2`,
      [id, uid]
    );
    return r.rows[0] || null;
  }

  async function full(uid, plan, tz) {
    const runs = await query(
      `SELECT id, distance_m, to_char(started_at AT TIME ZONE $2, 'YYYY-MM-DD') AS date
         FROM run_activities
        WHERE user_id = $1 AND started_at >= $3::date - 1 AND started_at < $3::date + $4::int * 7 + 1`,
      [uid, tz, plan.start_date, plan.weeks.length]
    );
    return { ...withResults(plan, runs.rows), is_main: (await mainId(uid)) === plan.id };
  }
  const tzOf = (req) => (validTz(req.query.tz) ? req.query.tz : 'UTC');

  app.get('/api/running/plans', guard, async (req, res) => {
    try {
      const r = await query(
        `SELECT id, name, to_char(start_date, 'YYYY-MM-DD') AS start_date, jsonb_array_length(weeks) AS weeks
           FROM training_plans WHERE user_id = $1 ORDER BY id`,
        [req.user.id]
      );
      res.json({ plans: r.rows, main_id: await mainId(req.user.id) });
    } catch { fail(res); }
  });

  app.post('/api/running/plans', guard, writeLimiter, async (req, res) => {
    const { value: v, error } = readPlan(req.body);
    if (error) return res.status(400).json({ error });
    try {
      const r = await query(
        `INSERT INTO training_plans (user_id, name, start_date, days, weeks)
         SELECT $1, $2, $3, $4, $5 WHERE (SELECT COUNT(*) FROM training_plans WHERE user_id = $1) < $6
         RETURNING id`,
        [req.user.id, v.name, v.start_date, JSON.stringify(v.days), JSON.stringify(v.weeks), MAX_PLANS]
      );
      if (!r.rows[0]) return res.status(409).json({ error: `You can keep up to ${MAX_PLANS} plans. Delete one first.` });
      const plan = await load(req.user.id, r.rows[0].id);
      res.status(201).json({ plan: await full(req.user.id, plan, tzOf(req)) });
    } catch { fail(res); }
  });

  // The file is read in memory and thrown away; the member saves the draft they like with POST.
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE, files: 1, fields: 0 },
    fileFilter: (_req, file, cb) => cb(null, /\.(xlsx|csv)$/i.test(file.originalname)),
  }).single('file');
  const receive = (req, res, next) => upload(req, res, (err) => {
    if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'The file is larger than 2 MB', code: 'too_big' });
    if (err || !req.file) return res.status(400).json({ error: 'Choose an .xlsx or .csv file', code: 'file_type' });
    next();
  });
  app.post('/api/running/plans/parse', guard, writeLimiter, receive, async (req, res) => {
    let drafts;
    try {
      drafts = await readPlanFile(req.file.buffer, req.file.originalname);
    } catch {
      return res.status(400).json({ error: "Couldn't read that file", code: 'unreadable' });
    }
    if (!drafts.length) return res.status(422).json({ error: 'No weekly plan found in that file', code: 'no_plan' });
    res.json({ drafts });
  });

  app.get('/api/running/plans/:id', guard, async (req, res) => {
    try {
      const plan = await load(req.user.id, idOf(req.params.id));
      if (!plan) return missing(res);
      res.json({ plan: await full(req.user.id, plan, tzOf(req)) });
    } catch { fail(res); }
  });

  app.put('/api/running/plans/:id', guard, writeLimiter, async (req, res) => {
    const { value: v, error } = readPlan(req.body);
    if (error) return res.status(400).json({ error });
    const id = idOf(req.params.id), uid = req.user.id;
    try {
      const r = await query(
        `UPDATE training_plans SET name = $4, start_date = $5, days = $6, weeks = $7, rev = rev + 1, updated_at = NOW()
          WHERE id = $1 AND user_id = $2 AND rev = $3 RETURNING id`,
        [id, uid, Number.isInteger(req.body.rev) ? req.body.rev : 0, v.name, v.start_date, JSON.stringify(v.days), JSON.stringify(v.weeks)]
      );
      const plan = await load(uid, id);
      if (!plan) return missing(res);
      if (!r.rows[0]) return res.status(409).json({ error: 'The plan changed somewhere else. Reload it first.', code: 'stale' });
      res.json({ plan: await full(uid, plan, tzOf(req)) });
    } catch { fail(res); }
  });

  app.delete('/api/running/plans/:id', guard, writeLimiter, async (req, res) => {
    try {
      const r = await query(`DELETE FROM training_plans WHERE id = $1 AND user_id = $2`, [idOf(req.params.id), req.user.id]);
      if (!r.rowCount) return missing(res);
      res.json({ ok: true, main_id: await mainId(req.user.id) });
    } catch { fail(res); }
  });

  app.post('/api/running/plans/:id/main', guard, writeLimiter, async (req, res) => {
    try {
      const r = await query(
        `UPDATE users u SET main_plan_id = p.id FROM training_plans p
          WHERE u.id = $2 AND p.id = $1 AND p.user_id = u.id RETURNING p.id`,
        [idOf(req.params.id), req.user.id]
      );
      if (!r.rows[0]) return missing(res);
      res.json({ main_id: r.rows[0].id });
    } catch { fail(res); }
  });

  app.patch('/api/running/plans/:id/sessions/:sid', guard, writeLimiter, async (req, res) => {
    const { done, unlink } = req.body || {};
    const unlinking = Number.isInteger(unlink) && unlink > 0;
    if (typeof done !== 'boolean' && !unlinking) return res.status(400).json({ error: 'Nothing to update' });
    const id = idOf(req.params.id), uid = req.user.id;
    try {
      // Read, change, write if nobody else wrote in between; a couple of quick ticks at once just retry.
      for (let tries = 0; tries < 5; tries++) {
        const plan = await load(uid, id);
        if (!plan) return missing(res);
        const s = plan.weeks.flatMap(w => w.sessions).find(x => x.id === req.params.sid);
        if (!s) return res.status(404).json({ error: 'Session not found' });
        if (unlinking) {
          s.unlinked = [...(s.unlinked || []).filter(n => n !== unlink), unlink].slice(-20);
          delete s.done;
        } else if (done) {
          s.done = true;
          delete s.unlinked;      // ticking it again lets a matching run link again
        } else {
          delete s.done;
        }
        const r = await query(
          `UPDATE training_plans SET weeks = $4, rev = rev + 1, updated_at = NOW()
            WHERE id = $1 AND user_id = $2 AND rev = $3 RETURNING rev`,
          [id, uid, plan.rev, JSON.stringify(plan.weeks)]
        );
        if (r.rows[0]) return res.json({ plan: await full(uid, { ...plan, rev: r.rows[0].rev }, tzOf(req)) });
      }
      res.status(409).json({ error: 'The plan changed somewhere else. Reload it first.', code: 'stale' });
    } catch { fail(res); }
  });

  app.get('/api/running/plans/:id/export', guard, async (req, res) => {
    try {
      const plan = await load(req.user.id, idOf(req.params.id));
      if (!plan) return missing(res);
      const file = await writePlanFile(plan);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="training-plan.xlsx"');
      res.send(file);
    } catch { fail(res); }
  });

  return ready;
}

module.exports = { registerTrainingPlan, _test: { readPlan, withResults, sessionDate } };
