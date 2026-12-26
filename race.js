// race.js — the home page's running-track race (the desktop "world" landing page):
//   POST /api/race/start   {course}            → { token }   a signed start ticket (members only)
//   POST /api/race/finish  {token, time_ms, splits} → { best_ms, rank }  posts a lap to the board
//   GET  /api/race/board?course=track           → top 10, one row per member, public
//   GET  /api/race/me?course=track              → your best and rank (members only)
//
// Anyone can race on the page; only members post, and posting is a choice they make after a lap.
// The board shows first name + last initial ("Dana L."), never the full name or anything else.
//
// What the server can check about a lap it didn't watch:
//   - it came from a start ticket this member got (signed, single use, at most 10 minutes old),
//   - the member really spent that long between start and finish (server clock, minus slack),
//   - every split is no faster than the course allows at top speed (MIN_SPLITS_MS).
// A forged lap can therefore never beat a perfect run at top speed.

const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { rateLimit, MemoryStore } = require('express-rate-limit');

// Kept in step with the frontend's src/pages/home/world/race.js: the shortest legal line between
// checkpoints (hugging the inner kerb) at the runner's top speed, rounded down a little.
const COURSES = {
  track: {
    checkpoints: 4,                         // 3 gates + the finish line
    MIN_SPLITS_MS: [3000, 3000, 3000, 3000], // each quarter: ≥ ~30.7 m at ≤ 9 m/s ≈ 3.4 s
    MIN_TOTAL_MS: 13000,                    // the lap: ≥ 122.8 m at ≤ 9 m/s ≈ 13.6 s
    MAX_TOTAL_MS: 10 * 60 * 1000,
  },
};
const COUNTDOWN_MS = 3000;   // the page counts 3-2-1 after it gets the ticket, before the clock runs
const CLOCK_SLACK_MS = 1500; // network and timer jitter in the member's favour
const TICKET_TTL_S = 10 * 60;
const BOARD_SIZE = 10;

// "Dana Levi" → "Dana L."; one word → that word; nothing → "Runner".
function boardName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Runner';
  const first = parts[0].slice(0, 20);
  return parts.length > 1 ? `${first} ${[...parts[parts.length - 1]][0].toUpperCase()}.` : first;
}

function checkLap(course, { time_ms, splits }, serverElapsedMs) {
  const c = COURSES[course];
  if (!Number.isInteger(time_ms) || time_ms < c.MIN_TOTAL_MS || time_ms > c.MAX_TOTAL_MS) return 'Time out of range';
  if (!Array.isArray(splits) || splits.length !== c.checkpoints || !splits.every(Number.isInteger)) return 'Bad splits';
  let prev = 0;
  for (let i = 0; i < splits.length; i++) {
    if (splits[i] - prev < c.MIN_SPLITS_MS[i]) return 'Split too fast';
    prev = splits[i];
  }
  if (splits[splits.length - 1] !== time_ms) return 'Splits don’t add up';
  if (time_ms > serverElapsedMs - COUNTDOWN_MS + CLOCK_SLACK_MS) return 'Lap longer than the race';
  return null;
}

function registerRace(app, { query, requireUser, secret }) {
  const key = crypto.createHmac('sha256', secret).update('fitflex-race-v1').digest('hex');
  const ready = query(`
    CREATE TABLE IF NOT EXISTS race_results (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      course     TEXT NOT NULL,
      time_ms    INTEGER NOT NULL CHECK (time_ms > 0),
      ticket     TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`)
    .then(() => query(`CREATE INDEX IF NOT EXISTS idx_race_results_board ON race_results(course, time_ms, created_at)`))
    .then(() => query(`CREATE INDEX IF NOT EXISTS idx_race_results_user ON race_results(user_id, course, time_ms)`))
    .catch(e => console.error('[race] table init error:', e.message));

  const store = new MemoryStore();
  const limiter = rateLimit({
    store, windowMs: 60 * 1000, limit: 30, keyGenerator: (req) => `race:${req.user.id}`,
    standardHeaders: true, legacyHeaders: false, validate: { keyGeneratorIpFallback: false },
    message: { error: 'Too many races. Take a breather.' },
  });
  const courseOf = (v) => (typeof v === 'string' && Object.prototype.hasOwnProperty.call(COURSES, v) ? v : null);

  // Best per member, ranked; ties go to whoever ran it first.
  const BOARD_SQL = `
    WITH best AS (
      SELECT DISTINCT ON (r.user_id) r.user_id, r.time_ms, r.created_at
        FROM race_results r WHERE r.course = $1
       ORDER BY r.user_id, r.time_ms, r.created_at
    )
    SELECT b.user_id, b.time_ms, b.created_at, u.name,
           RANK() OVER (ORDER BY b.time_ms, b.created_at)::int AS rank
      FROM best b JOIN users u ON u.id = b.user_id`;

  async function myBest(userId, course) {
    const r = await query(`SELECT time_ms, rank FROM (${BOARD_SQL}) x WHERE user_id = $2`, [course, userId]);
    return r.rows[0] ? { best_ms: r.rows[0].time_ms, rank: r.rows[0].rank } : { best_ms: null, rank: null };
  }

  app.post('/api/race/start', requireUser, limiter, (req, res) => {
    const course = courseOf(req.body?.course);
    if (!course) return res.status(400).json({ error: 'Unknown course' });
    const token = jwt.sign({ uid: req.user.id, course, t0: Date.now(), n: crypto.randomBytes(9).toString('base64url') },
      key, { expiresIn: TICKET_TTL_S });
    res.json({ token });
  });

  app.post('/api/race/finish', requireUser, limiter, async (req, res) => {
    let ticket;
    try { ticket = jwt.verify(String(req.body?.token || ''), key); } catch { return res.status(400).json({ error: 'Race ticket expired. Start again.' }); }
    if (ticket.uid !== req.user.id || !courseOf(ticket.course)) return res.status(400).json({ error: 'Not your race ticket' });
    const problem = checkLap(ticket.course, req.body || {}, Date.now() - ticket.t0);
    if (problem) return res.status(400).json({ error: problem });
    try {
      await ready;
      const ins = await query(
        `INSERT INTO race_results (user_id, course, time_ms, ticket) VALUES ($1, $2, $3, $4)
         ON CONFLICT (ticket) DO NOTHING RETURNING id`,
        [req.user.id, ticket.course, req.body.time_ms, ticket.n]);
      if (!ins.rows.length) return res.status(409).json({ error: 'This lap is already on the board' });
      res.json(await myBest(req.user.id, ticket.course));
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  app.get('/api/race/board', async (req, res) => {
    const course = courseOf(req.query.course || 'track');
    if (!course) return res.status(400).json({ error: 'Unknown course' });
    try {
      await ready;
      const r = await query(`${BOARD_SQL} ORDER BY rank, created_at LIMIT $2`, [course, BOARD_SIZE]);
      res.set('Cache-Control', 'public, max-age=15');
      res.json({ course, board: r.rows.map(x => ({ rank: x.rank, name: boardName(x.name), time_ms: x.time_ms, at: x.created_at })) });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  app.get('/api/race/me', requireUser, async (req, res) => {
    const course = courseOf(req.query.course || 'track');
    if (!course) return res.status(400).json({ error: 'Unknown course' });
    try {
      await ready;
      res.json({ course, ...(await myBest(req.user.id, course)) });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  ready.resetRateLimits = () => store.resetAll();
  return ready;
}

module.exports = { registerRace, _test: { boardName, checkLap, COURSES } };
