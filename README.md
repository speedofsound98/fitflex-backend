# FitFlex Backend

Node.js + Express 5 + PostgreSQL API for the FitFlex fitness marketplace.

---

## Stack

- Node.js + Express 5
- PostgreSQL (local via Homebrew, production via Render PostgreSQL)
- bcryptjs — password hashing
- jsonwebtoken — JWT auth (httpOnly cookie + Authorization header fallback)
- Resend — transactional email + .ics calendar attachments
- Stripe — credit pack payments
- Twilio — WhatsApp notifications (optional)
- node-cron — 24h class and event reminder schedulers
- multer — file uploads (cover photos + workout plan parsing)
- cloudinary — CDN storage for studio cover photos in production
- exceljs — Excel/CSV parsing with cell-level color extraction

---

## Folder Structure

```
fitflex-backend/
├── server.js               ← All routes in one file
├── schema/
│   └── fitflex_schema.sql  ← PostgreSQL table definitions
├── .env                    ← Environment variables (never committed)
├── package.json
└── README.md
```

---

## Local Setup

**1. Install dependencies**
```bash
npm install
```

**2. Create `.env`**
```
PORT=3000
DATABASE_URL=postgresql://<your-mac-username>@localhost:5432/fitflex
FRONTEND_URL=http://localhost:5173
JWT_SECRET=your-random-secret
NODE_ENV=development

# Email (leave blank to skip in dev — emails log to console instead)
RESEND_API_KEY=
RESEND_FROM_EMAIL=FitFlex <noreply@yourdomain.com>

# Stripe (leave blank to disable payments)
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=

# Twilio WhatsApp (leave blank to disable)
TWILIO_ACCOUNT_SID=
TWILIO_AUTH_TOKEN=
TWILIO_WHATSAPP_FROM=whatsapp:+14155238886
```

**3. Start PostgreSQL and create the DB**
```bash
brew services start postgresql
createdb fitflex
psql fitflex < schema/fitflex_schema.sql
```

**4. Start the server**
```bash
node server.js
# → http://localhost:3000
```

**5. Verify**
```bash
curl http://localhost:3000/api/ping
# → {"ok":true,"message":"pong from backend"}
```

---

## Auth

- JWT signed on login/signup, stored in **httpOnly cookie** and returned in the response body
- Frontend sends JWT as `Authorization: Bearer <token>` header on authenticated requests
- `requireAuth` middleware — enforces auth, 401 if missing
- `optionalAuth` middleware — attaches user if JWT present, continues without error if not
- `POST /api/logout` clears the cookie
- Password resets work for both users and studios; studio resets use a negative user_id in the `password_resets` table

---

## API Endpoints

### Public
| Method | Path | Notes |
|--------|------|-------|
| GET | `/api/ping` | Health check |
| POST | `/api/signup/user` | `{name, email, password}`; optional `kinds`: up to 5 of `run, yoga, shiatsu, pilates, lift`, duplicates dropped, anything else 400. Response `user.kinds` |
| POST | `/api/signup/studio` | `{name, email, password, location?}`; sending `kinds` is a 400 (members only) |
| POST | `/api/login` | Rate limited 20/15min; a member's `user.kinds` is included (never for studios) |
| POST | `/api/logout` | Clears cookie |
| GET | `/api/classes` | All classes with studio info |
| GET | `/api/sport-types` | Sport type list |
| GET | `/api/studios/:id` | Public studio profile |
| GET | `/api/studios/:id/classes` | Studio's classes |
| GET | `/api/studios/:id/slots` | Studio's appointment slots |
| GET | `/api/credit-packs` | Available credit packs |
| GET | `/api/users/:id/profile` | Public user profile |
| GET | `/api/blog` | Published blog posts (list) |
| GET | `/api/blog/:slug` | Single published blog post |
| GET | `/sitemap.xml` | XML sitemap (also mirrored as a static file on the frontend) |
| GET | `/api/groups` | All communities |
| GET | `/api/groups/:id` | Community detail |
| GET | `/api/groups/:id/events` | Events in a community |
| GET | `/api/events/:id` | Single event detail |
| GET | `/api/groups/:id/posts` | Posts in a community |
| GET | `/api/posts/:id/comments` | Comments on a post |
| GET | `/api/race/board?course=track` | Home page race: top 10, best lap per member, first name + last initial only |
| POST | `/auth/request-password-reset` | Rate limited 5/hr; works for users and studios |
| POST | `/auth/reset-password` | `{token, newPassword}` |

### User (JWT required)
| Method | Path | Notes |
|--------|------|-------|
| POST | `/api/book` | Checks credits + capacity, deducts credits |
| DELETE | `/api/bookings/:id` | Cancel + refund credits |
| GET | `/api/users/:id/bookings` | Booking history |
| GET | `/api/users/:id/settings` | Private settings, incl. `kinds` |
| PATCH | `/api/users/:id/settings` | Update name, bio, phone, public_fields |
| PATCH | `/api/users/:id/kinds` | `{kinds: [...]}` → `{kinds}`. The member's own kinds of mover; `[]` clears. Owner only; private, never on public responses |
| PATCH | `/api/users/:id/password` | Change password |
| GET | `/api/users/:id/purchases` | Credit purchase history |
| GET | `/api/users/:id/groups` | Groups the user belongs to |
| GET | `/api/users/:id/feed` | Activity feed from followed users |
| POST | `/api/users/:id/follow` | Follow a user |
| DELETE | `/api/users/:id/follow` | Unfollow a user |
| GET | `/api/users/:id/following` | Users this user follows |
| GET | `/api/users/:id/followers` | Users following this user |
| POST | `/api/slots/:id/book` | Book an appointment slot |
| DELETE | `/api/slots/:id/book` | Cancel appointment slot booking |
| POST | `/api/payments/create-session` | Stripe Checkout session |
| POST | `/api/groups` | Create a community |
| POST | `/api/groups/:id/join` | Join a community |
| DELETE | `/api/groups/:id/leave` | Leave a community |
| DELETE | `/api/groups/:id` | Delete a community (owner only) |
| PATCH | `/api/groups/:id` | Update community details (owner only) |
| POST | `/api/groups/:id/events` | Create an event in a community |
| PATCH | `/api/events/:id` | Update event (creator only) |
| DELETE | `/api/events/:id` | Delete event (creator only) |
| POST | `/api/events/:id/rsvp` | RSVP to an event |
| DELETE | `/api/events/:id/rsvp` | Cancel RSVP |
| POST | `/api/groups/:id/posts` | Create a post in a community |
| DELETE | `/api/posts/:id` | Delete a post (author only) |
| POST | `/api/posts/:id/comments` | Comment on a post |
| DELETE | `/api/comments/:id` | Delete a comment (author only) |
| GET | `/api/messages/inbox` | DM inbox (threads with unread counts) |
| GET | `/api/messages/:type/:partnerId` | Conversation with a user or studio |
| POST | `/api/messages/:type/:recipientId` | Send a direct message |
| GET | `/api/nutrition?date=YYYY-MM-DD` | Day's food entries + macro totals + user goal (users only) |
| POST | `/api/nutrition` | Add a food entry `{date?, name, protein, carbs, fat, calories, mode}` (`mode`: `exact`\|`estimate`) |
| DELETE | `/api/nutrition/:id` | Delete one of the caller's entries |
| POST | `/api/nutrition/water` | Adjust the day's water total by `{delta}` ml (±, clamped 0–20000); returns new total |
| PATCH | `/api/nutrition/goal` | Update daily targets `{protein, carbs, fat, calories, water}` (merge-safe — partial updates keep other fields) |
| PATCH | `/api/nutrition/profile` | Save the private body/training profile + computed goals `{profile, goal}`; preserves the water target |
| POST | `/api/race/start` | Home page race: `{course}` → signed single-use start ticket (members only, 30/min) |
| POST | `/api/race/finish` | `{token, time_ms, splits}` → posts the lap; refuses laps faster than the course allows or longer than the time since start |
| GET | `/api/race/me?course=track` | Your best lap and rank |

### Studio (JWT required)
| Method | Path | Notes |
|--------|------|-------|
| POST | `/api/studios/:id/classes` | Create class |
| PATCH | `/api/classes/:id` | Update class |
| DELETE | `/api/classes/:id` | Delete class |
| GET | `/api/classes/:id/attendees` | Roster of booked users for a class |
| POST | `/api/classes/:id/message` | Email + notify all booked users |
| GET | `/api/studios/:id/analytics` | Booking counts per class |
| PATCH | `/api/studios/:id` | Update profile (about, city, neighbourhood, phone, website, instagram, accepts_enquiries, offers_appointments, opening_hour, closing_hour, tagline, cover_color, cover_photo) |
| PATCH | `/api/studios/:id/password` | Change password |
| POST | `/api/studios/:id/cover-photo` | Upload cover photo (multer → local dev / Cloudinary in prod) |
| POST | `/api/studios/:id/enquire` | User sends custom time enquiry |
| POST | `/api/studios/:id/slots` | Create appointment slot |
| DELETE | `/api/slots/:id` | Delete appointment slot |
| POST | `/api/groups/:id/broadcast` | Broadcast message to all group members |
| POST | `/api/workout-plan/parse` | Parse Excel/CSV; returns sheets with per-cell colors |
| POST | `/api/workout-plan/export` | Rebuild .xlsx from edited cell data; streams file with colors + bold preserved |

### Admin — Blog (`x-admin-secret` header)
| Method | Path | Notes |
|--------|------|-------|
| GET | `/api/admin/blog` | All posts, any status (includes `content`) |
| POST | `/api/admin/blog` | Create post (slug sanitized; sets `published_at` if status=published) |
| PATCH | `/api/admin/blog/:id` | Update post |
| DELETE | `/api/admin/blog/:id` | Delete post |
| PATCH | `/api/admin/blog/:id/approve` | Approve a pending submission → published (future studio/user posts) |

### Notifications (JWT required)
| Method | Path | Notes |
|--------|------|-------|
| GET | `/api/notifications` | Last 50 notifications + unread count |
| PATCH | `/api/notifications/read-all` | Mark all as read |
| PATCH | `/api/notifications/:id/read` | Mark one as read |

### Stripe Webhook
| Method | Path | Notes |
|--------|------|-------|
| POST | `/api/payments/webhook` | Raw body; credits added on payment success |

---

## Database Schema

| Table | Key columns |
|-------|-------------|
| `users` | id, name, email, password, credits(5), bio, public_fields, phone, email_prefs, nutrition_goal (JSONB daily targets), nutrition_profile (JSONB, private — sex/age/weight/height/weekly load), kinds (TEXT[], private — "What kind of mover are you?", `member-kinds.js`) |
| `nutrition_entries` | id, user_id, entry_date, name, protein, carbs, fat, calories, mode(exact/estimate), created_at |
| `nutrition_water` | user_id, entry_date, ml — one row per user per day (PK on both); `nutrition_goal.water` holds the ml target |
| `studios` | id, name, email, password, location, city, neighbourhood, about, phone, website, instagram, verified, accepts_enquiries, offers_appointments, opening_hour(9), closing_hour(18), tagline, cover_color('blue'), cover_photo |
| `classes` | id, studio_id, name, datetime, sport_type, credit_cost, capacity |
| `bookings` | id, user_id, class_id, payment_status, timestamp |
| `appointment_slots` | id, studio_id, datetime, duration_minutes, credit_cost, capacity, description |
| `slot_bookings` | id, slot_id, user_id, created_at |
| `password_resets` | id, user_id, token_hash, expires_at (negative user_id = studio) |
| `credit_purchases` | id, user_id, credits, amount_cents, stripe_session_id, expires_at |
| `notifications` | id, recipient_type, recipient_id, type, title, body, read |
| `groups` | id, name, description, cover_image_url, creator_id, creator_type, created_at |
| `group_members` | id, group_id, user_id, joined_at |
| `group_events` | id, group_id, creator_id, creator_type, title, description, datetime, location |
| `event_rsvps` | id, event_id, user_id, created_at |
| `group_posts` | id, group_id, author_id, author_type, content, image_url, created_at |
| `post_comments` | id, post_id, author_id, author_type, content, created_at |
| `user_follows` | id, follower_id, following_id, created_at |
| `direct_messages` | id, sender_type, sender_id, recipient_type, recipient_id, content, read, created_at |
| `blog_posts` | id, title, slug(unique), content(HTML), excerpt, cover_image, tags[], author_type, author_id, author_name, status(draft/pending/published/rejected), created_at, published_at |

> `blog_posts`, `nutrition_entries`, and `nutrition_water` self-create at server startup via `CREATE TABLE IF NOT EXISTS` in `server.js` (the `users.nutrition_goal` and `users.kinds` columns are added by an `ALTER TABLE … IF NOT EXISTS` migration there too) — not in `schema/fitflex_schema.sql`.

---

## Scheduled Jobs (node-cron)

- **24h class reminder** — runs hourly; emails + WhatsApp users booked into classes starting in ~24h
- **24h event reminder** — runs hourly; emails users who RSVPed to group events starting in ~24h

---

## Production (Render)

**Required env vars:**
| Variable | Value |
|----------|-------|
| `DATABASE_URL` | Render internal PostgreSQL URL |
| `FRONTEND_URL` | Frontend URL: `https://fitflex.nadavhardof.com` (password-reset links, Stripe return pages, sitemap) |
| `ADMIN_SECRET` | Admin dashboard password |
| `JWT_SECRET` | Random string (`openssl rand -hex 32`) |
| `NODE_ENV` | `production` |

**Optional (for features):**
| Variable | Feature |
|----------|---------|
| `RESEND_API_KEY` | Email notifications |
| `RESEND_FROM_EMAIL` | Email sender address |
| `STRIPE_SECRET_KEY` | Payments |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook verification |
| `TWILIO_ACCOUNT_SID` | WhatsApp |
| `TWILIO_AUTH_TOKEN` | WhatsApp |
| `TWILIO_WHATSAPP_FROM` | WhatsApp sender |
| `CLOUDINARY_CLOUD_NAME` | Studio cover photo CDN (production) |
| `CLOUDINARY_API_KEY` | Cloudinary |
| `CLOUDINARY_API_SECRET` | Cloudinary |
| `BACKEND_URL` | Public backend URL — used to construct local upload URLs in dev (e.g. `http://localhost:3000`) |

Auto-deploys on push to `main`.
