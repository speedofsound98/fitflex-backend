// Blog: posts in English and Hebrew, linked to each other and to the studio they're about,
// so Google and AI search can read them and connect them to the studio page.
//
// Translation model: a translation points at its original. The original (usually English)
// has translation_of = NULL; its Hebrew version has translation_of = <original id>. So a pair
// is one row pointing at the other, never a chain:
//   - a post can only be the translation of an original (a post whose translation_of is NULL),
//   - in the other language,
//   - and an original has at most one translation (unique index on translation_of).
// The API resolves the counterpart in both directions, so callers never need to know which
// side is the original.
//
// Slugs stay unique across both languages (the existing UNIQUE constraint). The URL already
// carries the language (/blog/x vs /he/blog/x), so a Hebrew post just needs its own Latin
// slug, e.g. what-is-shiatsu-he.
//
//   GET    /api/blog?lang=en|he&studio=<slug|id>   published posts (newest first)
//   GET    /api/blog/:slug                          one published post + translation + studio
//   GET    /api/admin/blog                          every post (admin)
//   POST   /api/admin/blog                          create (admin)
//   PATCH  /api/admin/blog/:id                      update (admin)
//   DELETE /api/admin/blog/:id                      delete (admin)
//   PATCH  /api/admin/blog/:id/approve              publish a pending post (admin)
//   GET    /api/studio/blog                         the signed-in studio's own posts
//   POST   /api/studio/blog                         a studio writes a post about itself
//   PATCH  /api/studio/blog/:id                     edit its own post
//   DELETE /api/studio/blog/:id                     delete its own post
//
// Studios publish themselves: a verified studio's post goes live as soon as it asks to
// publish; an unverified studio's post waits as 'pending' for the admin to approve.
// A studio's post is always about that studio (studio_id = the studio) and signed with its
// name; it can only edit and delete posts it wrote (author_type 'studio', author_id = it).
//
// Post HTML is sanitised on every write with an allowlist (cleanBlogHtml), so whatever is
// stored is safe to render as-is, whether the admin or a studio wrote it.

const sanitizeHtml = require('sanitize-html');

const LANGS = ['en', 'he'];
const STATUSES = ['draft', 'pending', 'published', 'rejected'];
const MAX = { title: 200, excerpt: 500, content: 200000, author_name: 80, cover_image: 500, tag: 40, tags: 20 };

function cleanBlogHtml(html) {
  if (!html) return '';
  return sanitizeHtml(String(html), {
    allowedTags: ['h1', 'h2', 'h3', 'h4', 'p', 'a', 'ul', 'ol', 'li', 'blockquote', 'strong', 'em', 's',
      'code', 'pre', 'br', 'hr', 'img', 'figure', 'figcaption'],
    allowedAttributes: {
      a: ['href', 'target', 'rel'],
      img: ['src', 'alt', 'title'],
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedSchemesByTag: { img: ['https'] },     // images only over https
    allowedSchemesAppliedToAttributes: ['href', 'src'],
    allowProtocolRelative: false,                 // no //evil.example links
    disallowedTagsMode: 'discard',
    transformTags: {
      a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer', target: '_blank' }),
    },
  });
}

// Same rule as studio slugs: lowercase letters, digits and single dashes, at least one letter.
function validPostSlug(s) {
  return typeof s === 'string' && s.length >= 3 && s.length <= 100 && /^[a-z0-9-]+$/.test(s) &&
    /[a-z]/.test(s) && !s.startsWith('-') && !s.endsWith('-') && !s.includes('--');
}
// The admin form has always normalised what was typed ("My Post!" → "my-post"); keep that.
const normaliseSlug = (s) => String(s).trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-')
  .replace(/^-+|-+$/g, '');

const isId = (v) => Number.isInteger(v) && v > 0 && v < 2 ** 31;
const idParam = (raw) => (/^\d{1,9}$/.test(String(raw)) ? Number(raw) : null);

function httpsUrl(v) {
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch { return false; }
}

// Validates an admin create/update body. `creating` requires title + slug.
// Returns { error } or { fields } (only the keys present in the body).
function cleanPostBody(body, { creating }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Send a JSON object' };
  const f = {};
  const text = (k, { required = false } = {}) => {
    if (!(k in body) || body[k] === undefined) {
      if (required) return `${k} is required`;
      return null;
    }
    const v = body[k];
    if (v !== null && typeof v !== 'string') return `${k} must be text`;
    const t = (v || '').trim();
    if (required && !t) return `${k} is required`;
    if (t.length > MAX[k]) return `${k} is too long (max ${MAX[k]} characters)`;
    f[k] = t;
    return null;
  };
  for (const [k, required] of [['title', creating], ['excerpt', false], ['author_name', false]]) {
    const e = text(k, { required });
    if (e) return { error: e };
  }
  if ('author_name' in f && !f.author_name) delete f.author_name; // empty → keep / default 'FitFlex'

  if (creating || ('slug' in body && body.slug !== undefined)) {
    if (typeof body.slug !== 'string') return { error: 'slug is required' };
    const slug = normaliseSlug(body.slug);
    if (!validPostSlug(slug)) {
      return { error: 'Address (slug): 3–100 Latin letters, digits and dashes, with at least one letter' };
    }
    f.slug = slug;
  }
  if ('content' in body && body.content !== undefined) {
    if (body.content !== null && typeof body.content !== 'string') return { error: 'content must be HTML text' };
    if ((body.content || '').length > MAX.content) return { error: 'content is too long' };
    f.content = cleanBlogHtml(body.content);
  }
  if ('cover_image' in body && body.cover_image !== undefined) {
    const v = body.cover_image;
    if (v === null || v === '') f.cover_image = null;
    else if (typeof v !== 'string' || v.length > MAX.cover_image || !httpsUrl(v)) {
      return { error: 'cover_image must be an http(s) address' };
    } else f.cover_image = v;
  }
  if ('tags' in body && body.tags !== undefined) {
    const t = body.tags;
    if (t === null) f.tags = [];
    else if (!Array.isArray(t) || t.length > MAX.tags || t.some(x => typeof x !== 'string' || x.length > MAX.tag)) {
      return { error: `tags must be a list of up to ${MAX.tags} short words` };
    } else f.tags = [...new Set(t.map(x => x.trim()).filter(Boolean))];
  }
  if ('status' in body && body.status !== undefined) {
    if (!STATUSES.includes(body.status)) return { error: `status must be one of ${STATUSES.join(', ')}` };
    f.status = body.status;
  }
  if ('lang' in body && body.lang !== undefined) {
    if (!LANGS.includes(body.lang)) return { error: "lang must be 'en' or 'he'" };
    f.lang = body.lang;
  }
  for (const k of ['translation_of', 'studio_id']) {
    if (!(k in body) || body[k] === undefined) continue;
    const v = body[k];
    if (v === null || v === '') { f[k] = null; continue; }
    if (!isId(v)) return { error: `${k} must be a post/studio id (a whole number) or null` };
    f[k] = v;
  }
  return { fields: f };
}

// What a studio may send: the post's text and links, and whether to publish. The studio,
// author and status are set by the server (see the studio routes).
const STUDIO_KEYS = ['title', 'slug', 'content', 'excerpt', 'cover_image', 'tags', 'lang', 'translation_of'];
function cleanStudioBody(body, { creating }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Send a JSON object' };
  const picked = {};
  for (const k of STUDIO_KEYS) if (k in body) picked[k] = body[k];
  if ('publish' in body && typeof body.publish !== 'boolean') return { error: 'publish must be true or false' };
  const out = cleanPostBody(picked, { creating });
  if (out.error) return out;
  return { fields: out.fields, publish: body.publish };
}

// Public shape of the counterpart / studio, as the post page and the crawler page need them.
const postSelect = ({ publishedOnly }) => `
  SELECT p.*,
         s.slug AS studio_slug, s.name AS studio_name, s.name_he AS studio_name_he,
         t.slug AS tr_slug, t.lang AS tr_lang, t.title AS tr_title
    FROM blog_posts p
    LEFT JOIN studios s ON s.id = p.studio_id
    LEFT JOIN LATERAL (
      SELECT x.slug, x.lang, x.title FROM blog_posts x
       WHERE ${publishedOnly ? "x.status = 'published' AND " : ''}x.id <> p.id
         AND (x.id = p.translation_of OR x.translation_of = p.id)
       ORDER BY x.id LIMIT 1
    ) t ON true`;
const POST_SELECT = postSelect({ publishedOnly: true });   // public: only a published translation shows
const ADMIN_SELECT = postSelect({ publishedOnly: false }); // admin: drafts too

function shapePost(r, { full = true } = {}) {
  const { studio_slug, studio_name, studio_name_he, tr_slug, tr_lang, tr_title, ...p } = r;
  const out = {
    ...p,
    translation: tr_slug ? { slug: tr_slug, lang: tr_lang, title: tr_title } : null,
    studio: studio_slug ? { slug: studio_slug, name: studio_name, name_he: studio_name_he } : null,
  };
  if (!full) delete out.content;
  return out;
}

function registerBlog(app, { query, requireAdmin, requireAuth, writeLimiter }) {
  const ready = (async () => {
    await query(`
      CREATE TABLE IF NOT EXISTS blog_posts (
        id           SERIAL PRIMARY KEY,
        title        TEXT NOT NULL,
        slug         TEXT NOT NULL UNIQUE,
        content      TEXT NOT NULL DEFAULT '',
        excerpt      TEXT NOT NULL DEFAULT '',
        cover_image  TEXT,
        tags         TEXT[] DEFAULT '{}',
        author_type  TEXT NOT NULL DEFAULT 'admin',
        author_id    INTEGER,
        author_name  TEXT NOT NULL DEFAULT 'FitFlex',
        status       TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('draft','pending','published','rejected')),
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        published_at TIMESTAMPTZ
      )`);
    // Bilingual + studio links. Existing posts become English.
    await query(`ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS lang TEXT NOT NULL DEFAULT 'en'
                   CONSTRAINT blog_posts_lang_check CHECK (lang IN ('en','he'))`);
    await query(`ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS translation_of INT
                   REFERENCES blog_posts(id) ON DELETE SET NULL`);
    await query(`ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS studio_id INT
                   REFERENCES studios(id) ON DELETE SET NULL`);
    await query('ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now()');
    // An original has at most one translation.
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_blog_posts_translation_of
                   ON blog_posts(translation_of) WHERE translation_of IS NOT NULL`);
    await query('CREATE INDEX IF NOT EXISTS idx_blog_posts_studio ON blog_posts(studio_id) WHERE studio_id IS NOT NULL');
  })();

  // ---------- public ----------

  app.get('/api/blog', async (req, res) => {
    const { lang, studio } = req.query;
    if (lang !== undefined && !LANGS.includes(lang)) return res.status(400).json({ error: "lang must be 'en' or 'he'" });
    let studioId = null, studioSlug = null;
    if (studio !== undefined) {
      if (typeof studio !== 'string') return res.status(400).json({ error: 'studio must be a page address or id' });
      const key = studio.toLowerCase();
      if (/^\d{1,9}$/.test(key)) studioId = Number(key);
      else if (/^[a-z0-9-]{1,60}$/.test(key)) studioSlug = key;
      else return res.status(400).json({ error: 'studio must be a page address or id' });
    }
    try {
      await ready;
      const r = await query(
        `${POST_SELECT}
          WHERE p.status = 'published'
            AND ($1::text IS NULL OR p.lang = $1)
            AND ($2::int IS NULL OR p.studio_id = $2)
            AND ($3::text IS NULL OR s.slug = $3)
          ORDER BY p.published_at DESC NULLS LAST, p.id DESC
          LIMIT 500`,
        [lang ?? null, studioId, studioSlug]
      );
      res.set('Cache-Control', 'public, max-age=60');
      res.json({
        posts: r.rows.map(x => {
          const p = shapePost(x, { full: false });
          return {
            id: p.id, title: p.title, slug: p.slug, excerpt: p.excerpt, cover_image: p.cover_image, tags: p.tags,
            author_name: p.author_name, author_type: p.author_type, published_at: p.published_at,
            updated_at: p.updated_at, lang: p.lang, translation: p.translation, studio: p.studio,
          };
        }),
      });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  app.get('/api/blog/:slug', async (req, res) => {
    const slug = String(req.params.slug || '').toLowerCase();
    if (slug.length > 100 || !/^[a-z0-9-]+$/.test(slug)) return res.status(404).json({ error: 'Post not found' });
    try {
      await ready;
      const r = await query(`${POST_SELECT} WHERE p.slug = $1 AND p.status = 'published'`, [slug]);
      if (!r.rows.length) return res.status(404).json({ error: 'Post not found' });
      res.set('Cache-Control', 'public, max-age=60');
      // Cleaned again on the way out too: covers posts saved before the sanitiser or edited in the
      // database, since the page and the crawler HTML put this content in as HTML.
      const post = shapePost(r.rows[0]);
      post.content = cleanBlogHtml(post.content);
      res.json({ post });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  // ---------- admin ----------

  // Checks lang / translation_of / studio_id for a post (id null when creating).
  // Returns null when fine, or { status, error }.
  // ownStudio (studio routes): the original must be a post about that studio.
  async function checkLinks(id, lang, translationOf, studioId, ownStudio = null) {
    if (studioId) {
      const s = await query('SELECT 1 FROM studios WHERE id=$1', [studioId]);
      if (!s.rows.length) return { status: 404, error: 'Studio not found' };
    }
    if (translationOf) {
      if (id && translationOf === id) return { status: 400, error: 'A post cannot be a translation of itself' };
      const o = await query('SELECT id, lang, translation_of, studio_id FROM blog_posts WHERE id=$1', [translationOf]);
      if (!o.rows.length || (ownStudio && o.rows[0].studio_id !== ownStudio)) {
        return { status: 404, error: 'The original post was not found' };
      }
      const orig = o.rows[0];
      if (orig.translation_of) {
        return { status: 400, error: 'That post is itself a translation: link to its original instead' };
      }
      if (orig.lang === lang) return { status: 400, error: 'A translation must be in the other language' };
      const other = await query('SELECT id FROM blog_posts WHERE translation_of=$1 AND id<>$2', [translationOf, id || 0]);
      if (other.rows.length) return { status: 409, error: 'That post already has a translation' };
      if (id) {
        const mine = await query('SELECT 1 FROM blog_posts WHERE translation_of=$1', [id]);
        if (mine.rows.length) return { status: 400, error: 'This post has its own translation, so it cannot be a translation' };
      }
    }
    if (id && !translationOf) {
      // Changing an original's language must keep its translation in the other language.
      const t = await query('SELECT lang FROM blog_posts WHERE translation_of=$1', [id]);
      if (t.rows.length && t.rows[0].lang === lang) {
        return { status: 400, error: 'Its translation is already in that language' };
      }
    }
    return null;
  }

  app.get('/api/admin/blog', requireAdmin, async (req, res) => {
    try {
      await ready;
      const r = await query(`${ADMIN_SELECT} ORDER BY p.created_at DESC`);
      res.json({ posts: r.rows.map(x => shapePost(x)) });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  const dbError = (res, e) => {
    if (e.code === '23505') {
      if (/translation/.test(e.constraint || '')) return res.status(409).json({ error: 'That post already has a translation' });
      return res.status(409).json({ error: 'Slug already exists' });
    }
    if (e.code === '23503') return res.status(404).json({ error: 'Linked post or studio not found' });
    return res.status(500).json({ error: 'Server error' });
  };

  app.post('/api/admin/blog', requireAdmin, async (req, res) => {
    const { error, fields: f } = cleanPostBody(req.body, { creating: true });
    if (error) return res.status(400).json({ error });
    const lang = f.lang || 'en';
    const status = f.status || 'draft';
    try {
      await ready;
      const bad = await checkLinks(null, lang, f.translation_of || null, f.studio_id || null);
      if (bad) return res.status(bad.status).json({ error: bad.error });
      const r = await query(
        `INSERT INTO blog_posts (title, slug, content, excerpt, cover_image, tags, author_name, author_type, status,
                                 published_at, lang, translation_of, studio_id, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'admin',$8,$9,$10,$11,$12,now()) RETURNING id`,
        [f.title, f.slug, f.content || '', f.excerpt || '', f.cover_image || null, f.tags || [],
          f.author_name || 'FitFlex', status, status === 'published' ? new Date() : null,
          lang, f.translation_of || null, f.studio_id || null]
      );
      const out = await query(`${ADMIN_SELECT} WHERE p.id=$1`, [r.rows[0].id]);
      res.status(201).json({ post: shapePost(out.rows[0]) });
    } catch (e) {
      dbError(res, e);
    }
  });

  app.patch('/api/admin/blog/:id', requireAdmin, async (req, res) => {
    const id = idParam(req.params.id);
    if (!id) return res.status(404).json({ error: 'Post not found' });
    const { error, fields: f } = cleanPostBody(req.body, { creating: false });
    if (error) return res.status(400).json({ error });
    try {
      await ready;
      const existing = await query('SELECT * FROM blog_posts WHERE id=$1', [id]);
      if (!existing.rows.length) return res.status(404).json({ error: 'Post not found' });
      const cur = existing.rows[0];
      const next = { ...cur, ...f };
      if ('title' in f && !f.title) return res.status(400).json({ error: 'title is required' });
      const linksChanged = ['lang', 'translation_of', 'studio_id'].some(k => k in f);
      if (linksChanged) {
        const bad = await checkLinks(id, next.lang, next.translation_of, 'studio_id' in f ? next.studio_id : null);
        if (bad) return res.status(bad.status).json({ error: bad.error });
      }
      const pub = next.status === 'published' ? (cur.published_at || new Date()) : null;
      await query(
        `UPDATE blog_posts SET title=$1, slug=$2, content=$3, excerpt=$4, cover_image=$5, tags=$6, author_name=$7,
                status=$8, published_at=$9, lang=$10, translation_of=$11, studio_id=$12, updated_at=now()
          WHERE id=$13`,
        [next.title, next.slug, next.content, next.excerpt, next.cover_image, next.tags, next.author_name,
          next.status, pub, next.lang, next.translation_of, next.studio_id, id]
      );
      const out = await query(`${ADMIN_SELECT} WHERE p.id=$1`, [id]);
      res.json({ post: shapePost(out.rows[0]) });
    } catch (e) {
      dbError(res, e);
    }
  });

  app.delete('/api/admin/blog/:id', requireAdmin, async (req, res) => {
    const id = idParam(req.params.id);
    if (!id) return res.status(404).json({ error: 'Post not found' });
    try {
      await ready;
      await query('DELETE FROM blog_posts WHERE id=$1', [id]); // its translation's link becomes NULL
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  app.patch('/api/admin/blog/:id/approve', requireAdmin, async (req, res) => {
    const id = idParam(req.params.id);
    if (!id) return res.status(404).json({ error: 'Post not found' });
    try {
      await ready;
      const r = await query(
        `UPDATE blog_posts SET status='published', published_at=NOW(), updated_at=NOW() WHERE id=$1 RETURNING id`, [id]);
      if (!r.rows.length) return res.status(404).json({ error: 'Post not found' });
      const out = await query(`${ADMIN_SELECT} WHERE p.id=$1`, [id]);
      res.json({ post: shapePost(out.rows[0]) });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  // ---------- studios write their own posts ----------

  const studioOnly = (req, res, next) => requireAuth(req, res, () => {
    if (req.user?.role !== 'studio' || !isId(req.user.id)) return res.status(403).json({ error: 'Forbidden' });
    next();
  });
  const studioWrite = [writeLimiter, studioOnly];
  const studioInfo = async (id) => (await query('SELECT id, name, verified FROM studios WHERE id=$1', [id])).rows[0];
  // publish → live for a verified studio, waiting for the admin otherwise; no publish → draft.
  const studioStatus = (publish, verified) => (publish ? (verified ? 'published' : 'pending') : 'draft');
  const ownPost = async (id, studioId) => (await query(
    `SELECT * FROM blog_posts WHERE id=$1 AND author_type='studio' AND author_id=$2`, [id, studioId])).rows[0];

  app.get('/api/studio/blog', studioOnly, async (req, res) => {
    try {
      await ready;
      const me = await studioInfo(req.user.id);
      if (!me) return res.status(404).json({ error: 'Studio not found' });
      // Its own posts, plus posts the admin wrote about it (read-only, so it can translate them).
      const r = await query(`${ADMIN_SELECT} WHERE p.studio_id=$1 OR (p.author_type='studio' AND p.author_id=$1)
                              ORDER BY p.created_at DESC`, [me.id]);
      res.json({
        verified: !!me.verified,
        posts: r.rows.map(x => ({ ...shapePost(x), mine: x.author_type === 'studio' && x.author_id === me.id })),
      });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  app.post('/api/studio/blog', studioWrite, async (req, res) => {
    const { error, fields: f, publish } = cleanStudioBody(req.body, { creating: true });
    if (error) return res.status(400).json({ error });
    try {
      await ready;
      const me = await studioInfo(req.user.id);
      if (!me) return res.status(404).json({ error: 'Studio not found' });
      const lang = f.lang || 'en';
      const status = studioStatus(publish, me.verified);
      const bad = await checkLinks(null, lang, f.translation_of || null, null, me.id);
      if (bad) return res.status(bad.status).json({ error: bad.error });
      const r = await query(
        `INSERT INTO blog_posts (title, slug, content, excerpt, cover_image, tags, author_name, author_type, author_id,
                                 status, published_at, lang, translation_of, studio_id, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'studio',$8,$9,$10,$11,$12,$8,now()) RETURNING id`,
        [f.title, f.slug, f.content || '', f.excerpt || '', f.cover_image || null, f.tags || [], me.name.slice(0, MAX.author_name),
          me.id, status, status === 'published' ? new Date() : null, lang, f.translation_of || null]
      );
      const out = await query(`${ADMIN_SELECT} WHERE p.id=$1`, [r.rows[0].id]);
      res.status(201).json({ post: { ...shapePost(out.rows[0]), mine: true } });
    } catch (e) {
      dbError(res, e);
    }
  });

  app.patch('/api/studio/blog/:id', studioWrite, async (req, res) => {
    const id = idParam(req.params.id);
    if (!id) return res.status(404).json({ error: 'Post not found' });
    const { error, fields: f, publish } = cleanStudioBody(req.body, { creating: false });
    if (error) return res.status(400).json({ error });
    try {
      await ready;
      const me = await studioInfo(req.user.id);
      const cur = me && await ownPost(id, me.id);
      if (!cur) return res.status(404).json({ error: 'Post not found' }); // not found = not yours
      if ('title' in f && !f.title) return res.status(400).json({ error: 'title is required' });
      const next = { ...cur, ...f };
      // Without `publish`, a live post stays live only for a verified studio.
      const wantLive = publish ?? (cur.status === 'published' || cur.status === 'pending');
      next.status = studioStatus(wantLive, me.verified);
      if (['lang', 'translation_of'].some(k => k in f)) {
        const bad = await checkLinks(id, next.lang, next.translation_of, null, me.id);
        if (bad) return res.status(bad.status).json({ error: bad.error });
      }
      const pub = next.status === 'published' ? (cur.published_at || new Date()) : null;
      await query(
        `UPDATE blog_posts SET title=$1, slug=$2, content=$3, excerpt=$4, cover_image=$5, tags=$6, status=$7,
                published_at=$8, lang=$9, translation_of=$10, author_name=$11, updated_at=now()
          WHERE id=$12 AND author_type='studio' AND author_id=$13`,
        [next.title, next.slug, next.content, next.excerpt, next.cover_image, next.tags, next.status, pub,
          next.lang, next.translation_of, me.name.slice(0, MAX.author_name), id, me.id]
      );
      const out = await query(`${ADMIN_SELECT} WHERE p.id=$1`, [id]);
      res.json({ post: { ...shapePost(out.rows[0]), mine: true } });
    } catch (e) {
      dbError(res, e);
    }
  });

  app.delete('/api/studio/blog/:id', studioWrite, async (req, res) => {
    const id = idParam(req.params.id);
    if (!id) return res.status(404).json({ error: 'Post not found' });
    try {
      await ready;
      const r = await query(`DELETE FROM blog_posts WHERE id=$1 AND author_type='studio' AND author_id=$2 RETURNING id`,
        [id, req.user.id]);
      if (!r.rows.length) return res.status(404).json({ error: 'Post not found' });
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Server error' });
    }
  });

  return { ready };
}

module.exports = { registerBlog, cleanBlogHtml, cleanPostBody, cleanStudioBody, validPostSlug, LANGS };
