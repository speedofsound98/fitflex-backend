// Fixture for `semgrep --test .semgrep` — not real code. ruleid: lines must match, ok: lines must not.
/* eslint-disable */
const guard = [];

// ok: running-route-missing-auth-guard
app.get('/api/running/routes', guard, async (req, res) => {});
// ok: running-route-missing-auth-guard
app.post('/api/running/activities', requireAuth, requireMember, async (req, res) => {});
// ok: running-route-missing-auth-guard
app.patch('/api/garmin/personal/connect', guard, handler);
// ok: running-route-missing-auth-guard
app.post('/api/garmin/business/webhook', verifyGarminSignature, handler);
// ok: running-route-missing-auth-guard
app.get('/api/runningclub', handler);
// ok: running-route-missing-auth-guard
app.get('/api/classes', handler);

// ruleid: running-route-missing-auth-guard
app.get('/api/running/stats', async (req, res) => {});
// ruleid: running-route-missing-auth-guard
app.delete('/api/running/routes/:id', requireMember, requireAuth, handler);
// ruleid: running-route-missing-auth-guard
app.post('/api/running/import', upload.single('file'), guard, handler);
// ruleid: running-route-missing-auth-guard
app.get('/api/garmin/status', optionalAuth, handler);
// ruleid: running-route-missing-auth-guard
router.put('/api/running', handler);

// ruleid: running-route-dynamic-path
app.get(`/api/${feature}/stats`, handler);
