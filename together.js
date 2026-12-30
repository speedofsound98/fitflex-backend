// together.js — "ran with": members link their own runs as one run done together. Each person keeps their own
// run, so distances and times can differ. Nobody is linked without saying yes.
//   GET    /api/running/invites                          what's waiting for my answer (runs and plans)
//   POST   /api/running/invites/runs/:id                 { accept: true, run_id? } or { accept: false }
//   GET    /api/running/activities/:id/together          who ran this with me
//   POST   /api/running/activities/:id/together          { user_id } invite someone
//   DELETE /api/running/activities/:id/together/:userId  take someone off (yourself, or a person you invited)
// Accepting links one of my own runs, or without run_id makes me a copy to correct. Linked people see each
// other's name, distance and time for that run. Never the GPS track, notes, title or route: a track can show
// where someone lives.
// A group holds one row per person. 'declined' rows stay, so a "no" (or leaving) can't be asked again.
// Mounted from running.js; plan invitations are answered in training-plan.js.

const MAX_PEOPLE = 20;

class Stop extends Error {
  constructor(status, error, code) { super(error); this.status = status; this.body = { error, code }; }
}

const idOf = (v) => (/^\d{1,9}$/.test(String(v)) && Number(v) > 0 ? Number(v) : null);

// Someone I may invite: searchable by name (their own setting), or following me, or followed by me.
// Anyone else looks the same as a member who doesn't exist.
async function invitee(db, me, userId) {
  const id = idOf(userId);
  if (!id || id === me) return null;
  const r = await db.query(
    `SELECT u.id, u.name FROM users u
      WHERE u.id = $2
        AND ((',' || COALESCE(u.public_fields, 'name') || ',') LIKE '%,name,%'
          OR EXISTS (SELECT 1 FROM user_follows f WHERE f.follower_id = $1 AND f.following_id = u.id)
          OR EXISTS (SELECT 1 FROM user_follows f WHERE f.follower_id = u.id AND f.following_id = $1))`,
    [me, id]
  );
  return r.rows[0] || null;
}

function registerTogether(app, { query, withTransaction, notify, guard, writeLimiter, inviteLimiter, defaultTitle }) {
  const ready = query(`
    CREATE TABLE IF NOT EXISTS run_groups (
      id         SERIAL PRIMARY KEY,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`)
    .then(() => query(`
      CREATE TABLE IF NOT EXISTS run_group_members (
        group_id   INTEGER NOT NULL REFERENCES run_groups(id) ON DELETE CASCADE,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        run_id     INTEGER UNIQUE REFERENCES run_activities(id) ON DELETE CASCADE,
        status     TEXT NOT NULL CHECK (status IN ('pending','accepted','declined')),
        invited_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (group_id, user_id),
        CHECK ((status = 'accepted') = (run_id IS NOT NULL))
      )`))
    .then(() => query(`CREATE INDEX IF NOT EXISTS idx_run_group_members_user ON run_group_members(user_id, status)`))
    .catch(e => console.error('[together] table init error:', e.message));

  const answer = (res, e) => (e instanceof Stop
    ? res.status(e.status).json(e.body)
    : res.status(500).json({ error: 'Server error' }));

  // My run and, if it has one, its group.
  async function myRun(db, me, runId) {
    const r = await db.query(
      `SELECT a.id, m.group_id, g.created_by
         FROM run_activities a
         LEFT JOIN run_group_members m ON m.run_id = a.id
         LEFT JOIN run_groups g ON g.id = m.group_id
        WHERE a.id = $1 AND a.user_id = $2`,
      [idOf(runId), me]
    );
    if (!r.rows[0]) throw new Stop(404, 'Run not found');
    return r.rows[0];
  }

  // Everyone on the run except me. An unanswered invitation shows only to whoever may take it back.
  async function people(me, run) {
    if (!run.group_id) return [];
    const r = await query(
      `SELECT u.id, u.name, m.status, a.distance_m, a.duration_s,
              (m.invited_by IS NOT DISTINCT FROM $2 OR $3::int IS NOT DISTINCT FROM $2) AS can_remove
         FROM run_group_members m
         JOIN users u ON u.id = m.user_id
         LEFT JOIN run_activities a ON a.id = m.run_id
        WHERE m.group_id = $1 AND m.user_id <> $2 AND m.status <> 'declined'
          AND (m.status = 'accepted' OR m.invited_by = $2 OR $3::int = $2)
        ORDER BY m.status, m.created_at, u.id`,
      [run.group_id, me, run.created_by]
    );
    return r.rows;
  }

  app.get('/api/running/activities/:id/together', guard, async (req, res) => {
    try {
      res.json({ people: await people(req.user.id, await myRun({ query }, req.user.id, req.params.id)) });
    } catch (e) { answer(res, e); }
  });

  app.post('/api/running/activities/:id/together', guard, inviteLimiter, async (req, res) => {
    const me = req.user.id;
    try {
      const target = await invitee({ query }, me, req.body?.user_id);
      if (!target) throw new Stop(404, 'Member not found');
      await withTransaction(async (db) => {
        await db.query(`SELECT id FROM run_activities WHERE id = $1 AND user_id = $2 FOR UPDATE`, [idOf(req.params.id), me]);
        const run = await myRun(db, me, req.params.id);
        let group = run.group_id;
        if (!group) {
          group = (await db.query(`INSERT INTO run_groups (created_by) VALUES ($1) RETURNING id`, [me])).rows[0].id;
          await db.query(`INSERT INTO run_group_members (group_id, user_id, run_id, status) VALUES ($1, $2, $3, 'accepted')`, [group, me, run.id]);
        }
        const now = await db.query(`SELECT user_id, status FROM run_group_members WHERE group_id = $1`, [group]);
        const there = now.rows.find(x => x.user_id === target.id);
        if (there?.status === 'declined') throw new Stop(409, 'They chose not to be on this run', 'declined');
        if (there) throw new Stop(409, 'Already invited', 'already');
        if (now.rows.length >= MAX_PEOPLE) throw new Stop(409, `Up to ${MAX_PEOPLE} people per run`, 'full');
        await db.query(`INSERT INTO run_group_members (group_id, user_id, status, invited_by) VALUES ($1, $2, 'pending', $3)`, [group, target.id, me]);
      });
      const name = (await query(`SELECT name FROM users WHERE id = $1`, [me])).rows[0]?.name || 'Someone';
      await notify({ recipientType: 'user', recipientId: target.id, type: 'run_together', title: `${name} says you ran together`, body: 'Open Running to confirm or decline.' });
      res.status(201).json({ people: await people(me, await myRun({ query }, me, req.params.id)) });
    } catch (e) { answer(res, e); }
  });

  app.delete('/api/running/activities/:id/together/:userId', guard, writeLimiter, async (req, res) => {
    const me = req.user.id, who = idOf(req.params.userId);
    try {
      const run = await myRun({ query }, me, req.params.id);
      if (!run.group_id || !who) throw new Stop(404, 'Not on this run');
      const r = who === me
        ? await query(`UPDATE run_group_members SET status = 'declined', run_id = NULL WHERE group_id = $1 AND user_id = $2`, [run.group_id, me])
        : await query(
          `DELETE FROM run_group_members m USING run_groups g
            WHERE g.id = m.group_id AND m.group_id = $1 AND m.user_id = $2 AND m.status <> 'declined'
              AND (m.invited_by = $3 OR g.created_by = $3)`,
          [run.group_id, who, me]);
      if (!r.rowCount) throw new Stop(404, 'Not on this run');
      res.json({ people: await people(me, await myRun({ query }, me, req.params.id)) });
    } catch (e) { answer(res, e); }
  });

  // Runs come with my own runs from around the same time, the likeliest first, to link instead of a copy.
  app.get('/api/running/invites', guard, async (req, res) => {
    const me = req.user.id;
    try {
      const runs = await query(
        `SELECT m.group_id AS id, u.name AS from_name, a.started_at, a.distance_m, a.duration_s,
                COALESCE((SELECT json_agg(x) FROM (
                   SELECT o.id, o.title, o.started_at, o.distance_m, o.duration_s FROM run_activities o
                    WHERE o.user_id = $1 AND o.started_at BETWEEN a.started_at - interval '3 hours' AND a.started_at + interval '3 hours'
                      AND NOT EXISTS (SELECT 1 FROM run_group_members t WHERE t.run_id = o.id AND t.group_id = m.group_id)
                    ORDER BY abs(extract(epoch FROM o.started_at - a.started_at)) LIMIT 5) x), '[]') AS matches
           FROM run_group_members m
           JOIN run_group_members i ON i.group_id = m.group_id AND i.user_id = m.invited_by AND i.status = 'accepted'
           JOIN run_activities a ON a.id = i.run_id
           JOIN users u ON u.id = m.invited_by
          WHERE m.user_id = $1 AND m.status = 'pending'
          ORDER BY m.created_at DESC LIMIT 20`,
        [me]
      );
      const plans = await query(
        `SELECT p.id, u.name AS from_name, p.name, to_char(p.start_date, 'YYYY-MM-DD') AS start_date, jsonb_array_length(p.weeks) AS weeks
           FROM training_plan_members m JOIN training_plans p ON p.id = m.plan_id JOIN users u ON u.id = p.user_id
          WHERE m.user_id = $1 AND m.status = 'pending'
          ORDER BY m.created_at DESC LIMIT 20`,
        [me]
      );
      res.json({ runs: runs.rows, plans: plans.rows });
    } catch (e) { answer(res, e); }
  });

  app.post('/api/running/invites/runs/:id', guard, writeLimiter, async (req, res) => {
    const me = req.user.id, group = idOf(req.params.id);
    const { accept, run_id: wanted, tz } = req.body || {};
    if (typeof accept !== 'boolean') return res.status(400).json({ error: 'Accept or decline' });
    try {
      const runId = await withTransaction(async (db) => {
        // One answer at a time per member, so two taps can't both make a copy.
        await db.query(`SELECT pg_advisory_xact_lock(hashtext('fitflex.run_together'), $1)`, [me]);
        const inv = await db.query(
          `SELECT m.invited_by, a.started_at, a.distance_m, a.duration_s, a.elevation_gain_m
             FROM run_group_members m
             LEFT JOIN run_group_members i ON i.group_id = m.group_id AND i.user_id = m.invited_by AND i.status = 'accepted'
             LEFT JOIN run_activities a ON a.id = i.run_id
            WHERE m.group_id = $1 AND m.user_id = $2 AND m.status = 'pending' FOR UPDATE OF m`,
          [group, me]
        );
        const from = inv.rows[0];
        if (!from || (accept && !from.started_at)) throw new Stop(404, 'Invitation not found', 'gone');
        if (!accept) {
          await db.query(`UPDATE run_group_members SET status = 'declined' WHERE group_id = $1 AND user_id = $2`, [group, me]);
          return null;
        }
        let mine;
        if (wanted !== undefined && wanted !== null) {
          const run = await myRun(db, me, wanted);
          mine = run.id;
          if (run.group_id) {
            // We each invited the other: my group has nobody else in it yet, so its invitations move here.
            const others = await db.query(
              `SELECT 1 FROM run_group_members WHERE group_id = $1 AND user_id <> $2 AND status = 'accepted' LIMIT 1`, [run.group_id, me]);
            if (others.rows[0]) throw new Stop(409, 'That run is already shared with others', 'taken');
            await db.query(
              `UPDATE run_group_members m SET group_id = $2
                WHERE m.group_id = $1 AND m.user_id <> $3
                  AND NOT EXISTS (SELECT 1 FROM run_group_members t WHERE t.group_id = $2 AND t.user_id = m.user_id)`,
              [run.group_id, group, me]);
            await db.query(`DELETE FROM run_groups WHERE id = $1`, [run.group_id]);
          }
        } else {
          const r = await db.query(
            `INSERT INTO run_activities (user_id, title, started_at, distance_m, duration_s, elevation_gain_m, source)
             VALUES ($1, $2, $3, $4, $5, $6, 'manual') RETURNING id`,
            [me, defaultTitle(from.started_at.toISOString(), tz), from.started_at, from.distance_m, from.duration_s, from.elevation_gain_m]);
          mine = r.rows[0].id;
        }
        await db.query(`UPDATE run_group_members SET status = 'accepted', run_id = $3 WHERE group_id = $1 AND user_id = $2`, [group, me, mine]);
        return mine;
      });
      res.json({ run_id: runId });
    } catch (e) { answer(res, e); }
  });

  return ready;
}

module.exports = { registerTogether, invitee, idOf };
