// training-plan.js — members' training plans: named plans, one of them the main one. A plan is weeks of
// sessions; running sessions are ticked by the member's own runs, everything else by hand.
//   GET    /api/running/plans                       my plans (summaries) + main_id
//   POST   /api/running/plans                       create
//   POST   /api/running/plans/parse                 read an Excel/CSV file into drafts (saves nothing)
//   GET    /api/running/plans/:id?tz=               one plan, each session with its result
//   PUT    /api/running/plans/:id                   replace it (needs the rev it was loaded with)
//   DELETE /api/running/plans/:id
//   POST   /api/running/plans/:id/main              make it the main plan
//   PATCH  /api/running/plans/:id/sessions/:sid     { done: bool }, { unlink: <run id> }, or my version of a
//                                                   shared session: { mine: { km, min } | { skip: true } | null }
//   POST   /api/running/plans/:id/people            { user_id } invite someone to train on it (owner)
//   DELETE /api/running/plans/:id/people/:userId    the owner removes someone, or a member leaves
//   POST   /api/running/invites/plans/:id           { accept: bool }
//   GET    /api/running/plans/:id/export            .xlsx
// A plan belongs to its owner; people who accepted an invitation train on it too. Everyone sees the same
// sessions, and each person has their own ticks and can have their own amount or skip a session (`adjust`,
// keyed by session id). Only the owner changes the plan itself. Together they see who did what: done or not,
// and each one's amount. Never each other's runs.
//
// The plan's shape: start_date is the first day of week 1 (a Monday or a Sunday; weeks run 7 days from it).
// days[slot] is the usual weekday (0 = Monday) of the slot-th session of a week. A session has a slot, a day
// of its own (an exception for that week), or both; its own day wins.
// Mounted from running.js.
const crypto = require('crypto');
const multer = require('multer');
const { invitee, idOf } = require('./together');
const { readPlanFile, writePlanFile, RUN_TYPES, OTHER_TYPES } = require('./training-plan-excel');

const MAX_PLANS = 30;
const MAX_WEEKS = 60;
const MAX_SESSIONS = 21;        // per week
const MAX_FILE = 2 * 1024 * 1024;
const MAX_PEOPLE = 10;           // on one plan, the owner included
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

// My version of a session from a request. → { value } (null = same as the plan) or { error }
function readMine(m, type) {
  if (m === null) return { value: null };
  if (typeof m !== 'object' || Array.isArray(m)) return { error: true };
  if (m.skip === true) return { value: { skip: true } };
  const km = amount(m.km, 500, 3), min = amount(m.min, 1440, 0);
  if (km === undefined || min === undefined || (km && !RUNS.has(type)) || !(km || min)) return { error: true };
  return { value: km ? { km, min: null } : { km: null, min } };
}

// The plan as one person has it: their own ticks and their own version (`mine`) of each session.
// The owner's ticks are in the plan, everyone else's in their `adjust`.
function planOf(plan, owner, adjust) {
  return {
    ...plan,
    weeks: plan.weeks.map(w => ({
      ...w,
      sessions: w.sessions.map(({ done, unlinked, ...s }) => {
        const a = adjust?.[s.id] || {};
        const ticks = owner ? { done, unlinked } : a;
        return { ...s, ...(ticks.done ? { done: true } : {}), ...(ticks.unlinked ? { unlinked: ticks.unlinked } : {}), ...(a.mine ? { mine: a.mine } : {}) };
      }),
    })),
  };
}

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
      const km = s.mine ? s.mine.km : s.km;
      if (RUNS.has(s.type) && !s.mine?.skip) {
        for (const r of byDate.get(out.date) || []) {
          if (closeEnough(km, r.distance_m) && !s.unlinked?.includes(r.id)) {
            pairs.push({ out, r, gap: km ? Math.abs(r.distance_m / 1000 - km) : 1000 });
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

function registerTrainingPlan(app, { query, notify, guard, writeLimiter, inviteLimiter, validTz }) {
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
    .then(() => query(`ALTER TABLE training_plans ADD COLUMN IF NOT EXISTS adjust JSONB NOT NULL DEFAULT '{}'`))
    // 'declined' rows stay, so a "no" (or leaving) can't be asked again.
    .then(() => query(`
      CREATE TABLE IF NOT EXISTS training_plan_members (
        plan_id    INTEGER NOT NULL REFERENCES training_plans(id) ON DELETE CASCADE,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status     TEXT NOT NULL CHECK (status IN ('pending','accepted','declined')),
        adjust     JSONB NOT NULL DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (plan_id, user_id)
      )`))
    .then(() => query(`CREATE INDEX IF NOT EXISTS idx_training_plan_members_user ON training_plan_members(user_id, status)`))
    .catch(e => console.error('[training-plan] table init error:', e.message));

  const fail = (res) => res.status(500).json({ error: 'Server error' });
  const missing = (res) => res.status(404).json({ error: 'Plan not found' });
  const notYours = (res) => res.status(403).json({ error: 'Only the person who made the plan can change it', code: 'not_owner' });

  // The chosen plan if I still have it, else my oldest, else the first one shared with me.
  async function mainId(uid) {
    const r = await query(
      `SELECT p.id FROM training_plans p JOIN users u ON u.id = $1
        WHERE p.user_id = $1
           OR EXISTS (SELECT 1 FROM training_plan_members m WHERE m.plan_id = p.id AND m.user_id = $1 AND m.status = 'accepted')
        ORDER BY (p.id = u.main_plan_id) DESC NULLS LAST, (p.user_id = $1) DESC, p.id LIMIT 1`,
      [uid]
    );
    return r.rows[0]?.id ?? null;
  }

  // A plan that's mine or that I joined, as stored; `owned` says which, `adjust` is my part.
  async function load(uid, id) {
    const r = await query(
      `SELECT p.id, p.name, to_char(p.start_date, 'YYYY-MM-DD') AS start_date, p.days, p.weeks, p.rev,
              p.user_id = $2 AS owned, CASE WHEN p.user_id = $2 THEN p.adjust ELSE m.adjust END AS adjust
         FROM training_plans p
         LEFT JOIN training_plan_members m ON m.plan_id = p.id AND m.user_id = $2 AND m.status = 'accepted'
        WHERE p.id = $1 AND (p.user_id = $2 OR m.user_id IS NOT NULL)`,
      [id, uid]
    );
    return r.rows[0] || null;
  }

  // What one person sees: their own results, and for a shared plan who else is on it and how they're doing.
  async function full(uid, { owned, adjust, ...plan }, tz) {
    const group = (await query(
      `SELECT u.id, u.name, TRUE AS owner, 'accepted' AS status, p.adjust, p.created_at
         FROM training_plans p JOIN users u ON u.id = p.user_id WHERE p.id = $1
       UNION ALL
       SELECT u.id, u.name, FALSE, m.status, m.adjust, m.created_at
         FROM training_plan_members m JOIN users u ON u.id = m.user_id
        WHERE m.plan_id = $1 AND (m.status = 'accepted' OR (m.status = 'pending' AND $2))
        ORDER BY owner DESC, created_at, id`,
      [plan.id, owned]
    )).rows;
    const others = group.filter(g => g.id !== uid);
    const training = others.filter(g => g.status === 'accepted');
    const runs = await query(
      `SELECT id, user_id, distance_m, to_char(started_at AT TIME ZONE $2, 'YYYY-MM-DD') AS date
         FROM run_activities
        WHERE user_id = ANY($1) AND started_at >= $3::date - 1 AND started_at < $3::date + $4::int * 7 + 1`,
      [[uid, ...training.map(g => g.id)], tz, plan.start_date, plan.weeks.length]
    );
    const resultsOf = (id, owner, adj) => withResults(planOf(plan, owner, adj), runs.rows.filter(r => r.user_id === id));
    const mine = resultsOf(uid, owned, adjust);
    if (training.length) {
      const theirs = training.map(g => ({ id: g.id, weeks: resultsOf(g.id, g.owner, g.adjust).weeks }));
      mine.weeks.forEach((w, i) => w.sessions.forEach((s, k) => {
        s.others = theirs.map((o) => {
          const x = o.weeks[i].sessions[k];
          return { id: o.id, done: !!x.result, ...(x.mine ? { mine: x.mine } : {}) };
        });
      }));
    }
    return {
      ...mine, owned, is_main: (await mainId(uid)) === plan.id,
      people: others.map(({ id, name, owner, status }) => ({ id, name, owner, status })),
    };
  }
  const tzOf = (req) => (validTz(req.query.tz) ? req.query.tz : 'UTC');

  app.get('/api/running/plans', guard, async (req, res) => {
    try {
      const r = await query(
        `SELECT p.id, p.name, to_char(p.start_date, 'YYYY-MM-DD') AS start_date, jsonb_array_length(p.weeks) AS weeks,
                CASE WHEN p.user_id <> $1 THEN u.name END AS shared_by
           FROM training_plans p JOIN users u ON u.id = p.user_id
          WHERE p.user_id = $1
             OR EXISTS (SELECT 1 FROM training_plan_members m WHERE m.plan_id = p.id AND m.user_id = $1 AND m.status = 'accepted')
          ORDER BY (p.user_id = $1) DESC, p.id`,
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
      if (!plan.owned) return notYours(res);
      if (!r.rows[0]) return res.status(409).json({ error: 'The plan changed somewhere else. Reload it first.', code: 'stale' });
      res.json({ plan: await full(uid, plan, tzOf(req)) });
    } catch { fail(res); }
  });

  app.delete('/api/running/plans/:id', guard, writeLimiter, async (req, res) => {
    try {
      const r = await query(`DELETE FROM training_plans WHERE id = $1 AND user_id = $2`, [idOf(req.params.id), req.user.id]);
      if (!r.rowCount) return (await load(req.user.id, idOf(req.params.id))) ? notYours(res) : missing(res);
      res.json({ ok: true, main_id: await mainId(req.user.id) });
    } catch { fail(res); }
  });

  app.post('/api/running/plans/:id/main', guard, writeLimiter, async (req, res) => {
    try {
      const r = await query(
        `UPDATE users u SET main_plan_id = p.id FROM training_plans p
          WHERE u.id = $2 AND p.id = $1
            AND (p.user_id = u.id OR EXISTS (SELECT 1 FROM training_plan_members m WHERE m.plan_id = p.id AND m.user_id = u.id AND m.status = 'accepted'))
        RETURNING p.id`,
        [idOf(req.params.id), req.user.id]
      );
      if (!r.rows[0]) return missing(res);
      res.json({ main_id: r.rows[0].id });
    } catch { fail(res); }
  });

  app.patch('/api/running/plans/:id/sessions/:sid', guard, writeLimiter, async (req, res) => {
    const { done, unlink, mine } = req.body || {};
    const unlinking = Number.isInteger(unlink) && unlink > 0;
    if (typeof done !== 'boolean' && !unlinking && mine === undefined) return res.status(400).json({ error: 'Nothing to update' });
    const id = idOf(req.params.id), uid = req.user.id;
    try {
      // Read, change, write if nobody else wrote in between; a couple of quick ticks at once just retry.
      for (let tries = 0; tries < 5; tries++) {
        const plan = await load(uid, id);
        if (!plan) return missing(res);
        const sessions = plan.weeks.flatMap(w => w.sessions);
        const session = sessions.find(x => x.id === req.params.sid);
        if (!session) return res.status(404).json({ error: 'Session not found' });
        const old = JSON.stringify(plan.adjust);
        // Leftovers of sessions the owner removed go away here.
        const adjust = Object.fromEntries(sessions.filter(x => plan.adjust[x.id]).map(x => [x.id, plan.adjust[x.id]]));
        const part = { ...adjust[session.id] };
        const s = plan.owned ? session : part;      // where my ticks are
        if (mine !== undefined) {
          const { value, error } = readMine(mine, session.type);
          if (error) return res.status(400).json({ error: 'Invalid change' });
          delete part.mine;
          if (value) part.mine = value;
          if (value?.skip) delete s.done;
        } else if (unlinking) {
          s.unlinked = [...(s.unlinked || []).filter(n => n !== unlink), unlink].slice(-20);
          delete s.done;
        } else if (done) {
          s.done = true;
          delete s.unlinked;      // ticking it again lets a matching run link again
          if (part.mine?.skip) delete part.mine;
        } else {
          delete s.done;
        }
        if (Object.keys(part).length) adjust[session.id] = part; else delete adjust[session.id];
        const r = plan.owned
          ? await query(
            `UPDATE training_plans SET weeks = $4, adjust = $5, rev = rev + 1, updated_at = NOW()
              WHERE id = $1 AND user_id = $2 AND rev = $3 RETURNING rev`,
            [id, uid, plan.rev, JSON.stringify(plan.weeks), JSON.stringify(adjust)])
          : await query(
            `UPDATE training_plan_members SET adjust = $4
              WHERE plan_id = $1 AND user_id = $2 AND status = 'accepted' AND adjust = $3::jsonb RETURNING plan_id`,
            [id, uid, old, JSON.stringify(adjust)]);
        if (r.rows[0]) return res.json({ plan: await full(uid, await load(uid, id) || plan, tzOf(req)) });
      }
      res.status(409).json({ error: 'The plan changed somewhere else. Reload it first.', code: 'stale' });
    } catch { fail(res); }
  });

  // ---------- training on it together ----------
  app.post('/api/running/plans/:id/people', guard, inviteLimiter, async (req, res) => {
    const uid = req.user.id, id = idOf(req.params.id);
    try {
      const plan = await load(uid, id);
      if (!plan) return missing(res);
      if (!plan.owned) return notYours(res);
      const target = await invitee({ query }, uid, req.body?.user_id);
      if (!target) return res.status(404).json({ error: 'Member not found' });
      const r = await query(
        `INSERT INTO training_plan_members (plan_id, user_id, status)
         SELECT $1, $2, 'pending' WHERE (SELECT COUNT(*) FROM training_plan_members WHERE plan_id = $1 AND status <> 'declined') < $3
         ON CONFLICT (plan_id, user_id) DO NOTHING RETURNING user_id`,
        [id, target.id, MAX_PEOPLE - 1]
      );
      if (!r.rows[0]) {
        const was = (await query(`SELECT status FROM training_plan_members WHERE plan_id = $1 AND user_id = $2`, [id, target.id])).rows[0]?.status;
        if (was === 'declined') return res.status(409).json({ error: 'They chose not to be on this plan', code: 'declined' });
        if (was) return res.status(409).json({ error: 'Already invited', code: 'already' });
        return res.status(409).json({ error: `Up to ${MAX_PEOPLE} people per plan`, code: 'full' });
      }
      const name = (await query(`SELECT name FROM users WHERE id = $1`, [uid])).rows[0]?.name || 'Someone';
      await notify({ recipientType: 'user', recipientId: target.id, type: 'plan_invite', title: `${name} invited you to a training plan`, body: 'Open Running to join or decline.' });
      res.status(201).json({ plan: await full(uid, plan, tzOf(req)) });
    } catch { fail(res); }
  });

  app.delete('/api/running/plans/:id/people/:userId', guard, writeLimiter, async (req, res) => {
    const uid = req.user.id, id = idOf(req.params.id), who = idOf(req.params.userId);
    try {
      const plan = await load(uid, id);
      if (!plan) return missing(res);
      if (who !== uid && !plan.owned) return notYours(res);
      const r = who === uid
        ? await query(`UPDATE training_plan_members SET status = 'declined', adjust = '{}' WHERE plan_id = $1 AND user_id = $2 AND status = 'accepted'`, [id, uid])
        : await query(`DELETE FROM training_plan_members WHERE plan_id = $1 AND user_id = $2 AND status <> 'declined'`, [id, who]);
      if (!r.rowCount) return res.status(404).json({ error: 'Not on this plan' });
      const now = await load(uid, id);
      res.json({ plan: now && await full(uid, now, tzOf(req)) });
    } catch { fail(res); }
  });

  app.post('/api/running/invites/plans/:id', guard, writeLimiter, async (req, res) => {
    const { accept } = req.body || {};
    if (typeof accept !== 'boolean') return res.status(400).json({ error: 'Accept or decline' });
    try {
      const r = await query(
        `UPDATE training_plan_members SET status = $3 WHERE plan_id = $1 AND user_id = $2 AND status = 'pending' RETURNING plan_id`,
        [idOf(req.params.id), req.user.id, accept ? 'accepted' : 'declined']
      );
      if (!r.rows[0]) return res.status(404).json({ error: 'Invitation not found', code: 'gone' });
      res.json({ plan_id: accept ? r.rows[0].plan_id : null });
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

module.exports = { registerTrainingPlan, _test: { readPlan, withResults, sessionDate, planOf, readMine } };
