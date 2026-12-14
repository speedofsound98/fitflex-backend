// Public studio pages, built for search visibility (Google and AI search).
//
// - Name-based addresses: /studios/laurence-berman instead of /studios/2. The studio
//   can change its slug; old slugs (and old numeric ids) keep resolving, so links and
//   search results never break.
// - Hebrew versions of the public text (name_he, tagline_he, about_he, location_he, city_he),
//   set by the studio. The Hebrew page falls back to the English text when empty.
// - services: what the studio offers, from a fixed list, so page titles and the
//   machine-readable business data say "Shiatsu" / "שיאצו" correctly.
//
//   GET /api/studio-pages/:key   key = slug, old slug or numeric id → { studio }
//   GET /api/studio-pages        every studio's slug + updated_at (for the sitemap)
//
// The studio's own PATCH /api/studios/:id (server.js) accepts the new fields through
// cleanPublicFields() and changeSlug().

const { PROFILE_PUBLIC_COLS } = require('./studio-profile');

const SERVICES = [
  'shiatsu', 'massage', 'reflexology', 'acupuncture', 'physiotherapy', 'yoga', 'pilates',
  'meditation', 'personal-training', 'hiit', 'crossfit', 'cycling', 'boxing',
  'martial-arts', 'dance', 'swimming', 'running',
];

// Page themes a studio can choose (null = FitFlex's classic look). Kept in step with the
// frontend's src/utils/pageThemes.js.
const PAGE_THEMES = ['calm'];

const PUBLIC_COLS = 'id, slug, name, name_he, city, city_he, neighbourhood, location, location_he, about, about_he, ' +
  'phone, website, instagram, verified, gender_he, page_theme, accepts_enquiries, offers_appointments, opening_hour, closing_hour, ' +
  'tagline, tagline_he, cover_color, cover_photo, services, updated_at, ' + PROFILE_PUBLIC_COLS;

// Max lengths for the new free-text fields. Empty string clears the field.
const SELECT_BY_ID = 'SELECT ' + PUBLIC_COLS + ' FROM studios WHERE id=$1';
const SELECT_BY_SLUG = 'SELECT ' + PUBLIC_COLS + ' FROM studios WHERE slug=$1';
const SELECT_BY_OLD_SLUG = 'SELECT ' + PUBLIC_COLS +
  ' FROM studios WHERE id=(SELECT studio_id FROM studio_slug_history WHERE slug=$1)';

const TEXT_LIMITS = { name_he: 80, tagline_he: 140, about_he: 3000, location_he: 160, city_he: 60 };

function slugify(name) {
  return String(name || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
}

// A slug must have a letter, so it can never be mistaken for an old numeric id.
function validSlug(s) {
  return typeof s === 'string' && s.length >= 3 && s.length <= 60 && /^[a-z0-9-]+$/.test(s) &&
    /[a-z]/.test(s) && !s.startsWith('-') && !s.endsWith('-') && !s.includes('--');
}

// Validates the new public fields in a PATCH body. Returns { error } or { fields }.
// Fields not present in the body are left out (not cleared).
function cleanPublicFields(body) {
  const fields = {};
  for (const [k, max] of Object.entries(TEXT_LIMITS)) {
    if (!(k in body)) continue;
    const v = body[k];
    if (v !== null && typeof v !== 'string') return { error: `${k} must be text` };
    const t = (v || '').trim();
    if (t.length > max) return { error: `${k} is too long (max ${max} characters)` };
    fields[k] = t || null;
  }
  // Hebrew grammatical gender for words about the studio (מאומת / מאומתת): 'f', 'm' or null.
  // The look of the studio's page: FitFlex's own ('classic') or one of the page themes.
  if ('page_theme' in body) {
    const th = body.page_theme === '' || body.page_theme === 'classic' ? null : body.page_theme;
    if (th !== null && !PAGE_THEMES.includes(th)) return { error: `page_theme must be one of: classic, ${PAGE_THEMES.join(', ')}` };
    fields.page_theme = th;
  }
  if ('gender_he' in body) {
    const g = body.gender_he === '' ? null : body.gender_he;
    if (g !== null && g !== 'f' && g !== 'm') return { error: "gender_he must be 'f', 'm' or empty" };
    fields.gender_he = g;
  }
  if ('services' in body) {
    const s = body.services;
    if (!Array.isArray(s) || s.length > SERVICES.length || s.some(x => !SERVICES.includes(x))) {
      return { error: 'services must be a list from the allowed treatments' };
    }
    fields.services = [...new Set(s)];
  }
  if ('slug' in body) {
    const slug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : body.slug;
    if (!validSlug(slug)) {
      return { error: 'Page address: 3–60 lowercase letters, digits and dashes, with at least one letter' };
    }
    fields.slug = slug;
  }
  return { fields };
}

function registerStudioPublic(app, { query }) {
  async function slugTaken(slug, exceptId) {
    const r = await query(
      `SELECT 1 FROM studios WHERE slug=$1 AND id<>$2
       UNION ALL SELECT 1 FROM studio_slug_history WHERE slug=$1 AND studio_id<>$2 LIMIT 1`,
      [slug, exceptId]
    );
    return r.rows.length > 0;
  }

  // Gives a studio a slug from its name if it has none (new signups, old rows).
  async function assignSlug(id) {
    const r = await query('SELECT name, slug FROM studios WHERE id=$1', [id]);
    if (!r.rows.length || r.rows[0].slug) return r.rows[0]?.slug || null;
    let base = slugify(r.rows[0].name);
    if (!validSlug(base)) base = `studio-${id}`; // e.g. a name only in Hebrew
    for (let n = 1; n < 50; n++) {
      const slug = n === 1 ? base : `${base.slice(0, 56)}-${n}`;
      if (await slugTaken(slug, id)) continue;
      try {
        await query('UPDATE studios SET slug=$1 WHERE id=$2 AND slug IS NULL', [slug, id]);
        return slug;
      } catch (e) {
        if (e.code !== '23505') throw e; // taken meanwhile: try the next one
      }
    }
    throw new Error('no free slug');
  }

  // Moves a studio to a new slug and keeps the old one as a redirect.
  // Returns { ok } or { conflict }.
  async function changeSlug(id, slug) {
    const cur = (await query('SELECT slug FROM studios WHERE id=$1', [id])).rows[0];
    if (!cur) return { ok: false };
    if (cur.slug === slug) return { ok: true };
    if (await slugTaken(slug, id)) return { conflict: true };
    try {
      await query('UPDATE studios SET slug=$1, updated_at=now() WHERE id=$2', [slug, id]);
    } catch (e) {
      if (e.code === '23505') return { conflict: true };
      throw e;
    }
    if (cur.slug) {
      await query(
        `INSERT INTO studio_slug_history (slug, studio_id) VALUES ($1,$2)
         ON CONFLICT (slug) DO UPDATE SET studio_id=EXCLUDED.studio_id`,
        [cur.slug, id]
      );
    }
    // Taking back one of your own old slugs: it's current again, not a redirect.
    await query('DELETE FROM studio_slug_history WHERE slug=$1 AND studio_id=$2', [slug, id]);
    return { ok: true };
  }

  const ready = (async () => {
    await query('ALTER TABLE studios ADD COLUMN IF NOT EXISTS slug TEXT');
    await query('CREATE UNIQUE INDEX IF NOT EXISTS uq_studios_slug ON studios(slug)');
    await query('ALTER TABLE studios ADD COLUMN IF NOT EXISTS name_he TEXT');
    await query('ALTER TABLE studios ADD COLUMN IF NOT EXISTS tagline_he TEXT');
    await query('ALTER TABLE studios ADD COLUMN IF NOT EXISTS about_he TEXT');
    await query('ALTER TABLE studios ADD COLUMN IF NOT EXISTS location_he TEXT');
    await query('ALTER TABLE studios ADD COLUMN IF NOT EXISTS city_he TEXT');
    await query(`ALTER TABLE studios ADD COLUMN IF NOT EXISTS gender_he TEXT
                   CONSTRAINT studios_gender_he_check CHECK (gender_he IN ('f','m'))`);
    await query('ALTER TABLE studios ADD COLUMN IF NOT EXISTS page_theme TEXT');
    await query(`ALTER TABLE studios ADD COLUMN IF NOT EXISTS services TEXT[] NOT NULL DEFAULT '{}'`);
    await query('ALTER TABLE studios ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now()');
    await query(`CREATE TABLE IF NOT EXISTS studio_slug_history (
      slug TEXT PRIMARY KEY,
      studio_id INT NOT NULL REFERENCES studios(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    const missing = await query('SELECT id FROM studios WHERE slug IS NULL ORDER BY id');
    for (const { id } of missing.rows) await assignSlug(id);
  })();

  app.get('/api/studio-pages', async (req, res) => {
    try {
      const r = await query(
        `SELECT slug, updated_at, (name_he IS NOT NULL OR about_he IS NOT NULL) AS has_he
           FROM studios WHERE slug IS NOT NULL ORDER BY verified DESC, id`
      );
      res.set('Cache-Control', 'public, max-age=300');
      res.json({ studios: r.rows });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  app.get('/api/studio-pages/:key', async (req, res) => {
    const key = String(req.params.key || '').toLowerCase();
    if (key.length > 60) return res.status(404).json({ error: 'Studio not found' });
    try {
      let r;
      if (/^\d{1,9}$/.test(key)) {
        r = await query(SELECT_BY_ID, [Number(key)]);
      } else {
        r = await query(SELECT_BY_SLUG, [key]);
        if (!r.rows.length) {
          r = await query(SELECT_BY_OLD_SLUG, [key]);
        }
      }
      if (!r.rows.length) return res.status(404).json({ error: 'Studio not found' });
      res.set('Cache-Control', 'public, max-age=60');
      res.json({ studio: r.rows[0] });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  return { ready, assignSlug, changeSlug };
}

module.exports = { registerStudioPublic, cleanPublicFields, slugify, validSlug, SERVICES, PAGE_THEMES, PUBLIC_COLS, SELECT_BY_ID };
