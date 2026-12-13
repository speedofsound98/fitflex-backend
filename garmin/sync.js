// garmin/sync.js — provider-agnostic pull sync: range → chunks → fetch → ingest / store dailies.
// Knows nothing about a specific provider beyond the interface in providers/common.js.

const { ingestActivities } = require('./ingest');
const { ProviderError, NotImplemented, MESSAGES } = require('./providers/common');
const { DecryptError } = require('./store');

const DAY_MS = 864e5;
const INITIAL_DAYS = 30;     // first sync of a pull provider with history
const OVERLAP_MS = DAY_MS;   // re-read the last day: late uploads, and dedupe makes it free
const MAX_CHUNKS = 400;      // hard stop for one sync call

function chunkRange(from, to, days) {
  const step = Math.max(1, days) * DAY_MS;
  const out = [];
  for (let t = from.getTime(); t < to.getTime() && out.length < MAX_CHUNKS; t += step) {
    out.push({ from: new Date(t), to: new Date(Math.min(t + step, to.getTime())) });
  }
  return out;
}

function createSync({ db, store, now = () => Date.now(), logger = console }) {
  // → { kind, inserted, duplicates, skipped, dailies } or { kind, error, message, busy? }
  async function syncConnection(conn, provider, { from, to } = {}) {
    // Atomic claim on the connection row: works across server instances (see store.claimSync).
    const claimed = await store.claimSync(conn.user_id, provider.kind);
    if (!claimed) return { kind: provider.kind, busy: true, error: 'BUSY', message: 'A sync is already running' };
    const claimedAt = claimed.sync_started_at;
    conn = claimed;
    const total = { kind: provider.kind, inserted: 0, upgraded: 0, duplicates: 0, skipped: 0, dailies: 0 };
    try {
      const end = to || new Date(now());
      const start = from || (conn.last_sync_at
        ? new Date(new Date(conn.last_sync_at).getTime() - OVERLAP_MS)
        : new Date(end.getTime() - INITIAL_DAYS * DAY_MS));
      for (const range of chunkRange(start, end, provider.maxRangeDays || 1)) {
        const acts = await provider.fetchActivities(conn, range);
        const r = await ingestActivities(db, conn.user_id, Array.isArray(acts) ? acts : []);
        total.inserted += r.inserted; total.upgraded += r.upgraded; total.duplicates += r.duplicates; total.skipped += r.skipped;
        const days = await provider.fetchDailies(conn, range);
        if (Array.isArray(days) && days.length) total.dailies += await store.saveDailies(conn.user_id, provider.kind, days);
        // Providers may refresh the access token mid-sync; re-read so the next chunk reuses it.
        conn = (await store.getConnection(conn.user_id, provider.kind)) || conn;
      }
      await store.markSynced(conn.user_id, provider.kind, end);
      return total;
    } catch (e) {
      // A stored credential that no longer decrypts (key rotated away, tampered row) won't fix itself:
      // ask the user to reconnect instead of promising a retry.
      const code = e instanceof ProviderError ? e.code
        : e instanceof NotImplemented ? 'NOT_CONFIGURED'
        : e instanceof DecryptError ? 'RECONNECT'
        : 'UPSTREAM';
      const message = MESSAGES[code];
      // Fixed strings only: never the error text, which could echo upstream content.
      logger.error(`[garmin] sync failed for a ${provider.kind} connection: ${code}`);
      await store.markError(conn.user_id, provider.kind, message).catch(() => {});
      return { ...total, error: code, message };
    } finally {
      await store.releaseSync(conn.user_id, provider.kind, claimedAt).catch(() => {
        logger.error('[garmin] could not release a sync claim (it expires after 10 minutes)');
      });
    }
  }

  return { syncConnection };
}

module.exports = { createSync, chunkRange, INITIAL_DAYS };
