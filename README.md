# Hive — City Living, Made Simple

A real estate listing platform for furnished, flexible-lease apartments. Built with Node.js, Express, EJS, and PostgreSQL.

**Live site:** https://hive-app-production-6bea.up.railway.app
**Custom domain:** https://hiveny.com (once DNS is configured)

---

## Tech Stack

- **Runtime:** Node.js
- **Framework:** Express.js
- **Templates:** EJS (server-side rendered)
- **Database:** PostgreSQL
- **Hosting:** Railway (app + database)
- **Domain:** Namecheap (hiveny.com)
- **Images:** Google Drive links (not local file storage)
- **Email:** Nodemailer via Gmail SMTP

---

## Getting Started

### Prerequisites
- Node.js 18+
- PostgreSQL 14+

### Local Setup

```bash
# 1. Clone the repo
git clone <repo-url>
cd saverasTest

# 2. Install dependencies
npm install

# 3. Set up environment variables
cp .env.example .env
# Edit .env with your database URL, SMTP credentials, etc.

# 4. Initialize the database (creates tables automatically on first run)
node server.js

# 5. Seed sample data (optional — creates admin user + sample listings)
node db/seed.js

# 6. Open http://localhost:3000
```

### Admin Access
- **URL:** `/admin`
- **Login:** `vineet.dutta@hiveny.com` — the password is set when seeding
  (`ADMIN_SEED_PASSWORD=<your-password> node db/seed.js`, or a random one is
  generated and printed once).
- Change it any time from **/admin/account**, or use the login page's
  **Forgot password?** link (emails a reset link to the site owner).

---

## Environment Variables

See `.env.example` for the full list. Key variables:

| Variable | Required | Description |
|----------|----------|-------------|
| `DATABASE_URL` | Yes | PostgreSQL connection string |
| `SESSION_SECRET` | Yes | Random string for session encryption |
| `RESEND_API_KEY` | Yes | Resend API key for all outbound mail |
| `MAIL_FROM` / `NOTIFY_EMAIL` | No | Sender identity and the inbox that receives landlord-inquiry, contact, and paid-application notifications (default `parth.rudakia@hiveny.com`) |
| `PAID_APP_CC_EMAILS` | No | Extra comma-separated recipients for the paid-application and identity-verified emails, on top of `NOTIFY_EMAIL` (default `vdutta1485@hotmail.com`; empty string = none) |
| `APPLY_NOW_USERNAME` | Yes | Shared username approved applicants use to open the Apply Now form (case doesn't matter). Without it and `APPLY_NOW_PASSWORD`, nobody can sign in |
| `APPLY_NOW_PASSWORD` | Yes | Shared password for the Apply Now sign-in. Change it to cut off old access |
| `APPLICATIONS_API_KEY` | Yes | Shared with the portal (same value on both). Apply Now uses it to list the New Jersey rooms applicants can pick, and to have the portal send the agreement automatically once the fee is paid. Without it the form falls back to typed address fields and every agreement is sent by the team |
| `REPLY_DOMAIN` / `RESEND_WEBHOOK_SECRET` | No | Inbound applicant replies into the admin panel (see below) |
| `ANTHROPIC_API_KEY` | No | Enables the "Rewrite with AI" button in the admin reply popup (Claude, via the Anthropic SDK) |
| `GOOGLE_API_KEY` | No | Google Drive API key for bulk image imports |
| `GOOGLE_PLACES_API_KEY` | No | Google Places API for reviews widget |
| `GOOGLE_PLACE_ID` | No | Google Maps Place ID for reviews |

---

## Project Structure

```
saverasTest/
├── server.js              # Express app entry point + DB migrations
├── db/
│   ├── pool.js            # PostgreSQL connection pool
│   ├── init.js            # Schema initialization
│   └── seed.js            # Sample data seeder
├── middleware/
│   └── auth.js            # Admin authentication guard
├── routes/
│   ├── public.js          # Public pages (home, properties, apply, partners)
│   ├── admin.js           # Admin panel (listings CRUD, bookings, applications)
│   └── api.js             # JSON API (listing search, transit lookup)
├── utils/
│   └── googleReviews.js   # Google Places API integration
├── views/
│   ├── public/            # Public-facing EJS templates
│   └── admin/             # Admin panel EJS templates
├── public/
│   ├── images/            # Static images (team photos)
│   └── uploads/           # File uploads (ephemeral on Railway)
├── package.json
├── .env.example
└── README.md
```

---

## Routes

### Public
| Method | Path | Description |
|--------|------|-------------|
| GET | `/` | Homepage with featured listings |
| GET | `/properties` | All listings with filters |
| GET | `/properties/:id` | Individual listing detail |
| GET | `/partners` | Partners/landlords page |
| GET/POST | `/apply` | Tenant application form |
| GET/POST | `/partners/apply` | Landlord inquiry form |

### Admin (requires login)
| Method | Path | Description |
|--------|------|-------------|
| GET | `/admin/dashboard` | Listings overview with filters |
| GET | `/admin/listings/new` | Create new listing |
| GET | `/admin/listings/:id/edit` | Edit listing |
| POST | `/admin/listings/:id/delete` | Delete listing |
| GET | `/admin/applications` | View tenant applications; "more" opens a popup to reply by email |
| POST | `/admin/applications/:id/reply` | Email a reply to the applicant (JSON, from the popup) |
| POST | `/webhooks/resend` | Resend `email.received` webhook: stores applicant replies |
| GET | `/admin/landlord-inquiries` | View landlord inquiries |
| GET | `/admin/bookings` | View all bookings |

### API
| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/listings` | JSON listings with filters |
| GET | `/api/transit?address=` | Transit station lookup |

---

## Database

Tables are auto-created on startup via migrations in `server.js`. Key tables:

- **listings** — Property listings with images, amenities, pricing
- **bookings** — Date reservations per listing
- **applications** — Tenant application submissions
- **application_messages** — Admin/applicant email thread per application (replies sent from the panel + inbound replies)
- **landlord_inquiries** — Landlord partnership inquiries
- **admin_users** — Admin login credentials (bcrypt hashed)
- **session** — Express session storage

---

## Deployment (Railway)

The app is deployed on Railway with automatic builds.

```bash
# Deploy from the project directory
cd saverasTest
railway up --detach
```

Railway provides:
- PostgreSQL database (auto-configured via `DATABASE_URL`)
- HTTPS with auto-SSL
- Custom domain support

### Environment Variables on Railway
Set via Railway dashboard or CLI:
```bash
railway variables set KEY=value
```

---

## Image Management

Images are stored as **Google Drive URLs** in the database. Do NOT use the file upload feature for production images — Railway's filesystem is ephemeral (files are lost on redeploy).

### Adding images to a listing:
1. Upload images to a Google Drive folder
2. Set folder sharing to "Anyone with the link"
3. In the admin listing editor, paste the folder link to import all images
4. Or paste individual file links one at a time

---

## Email Notifications

When someone submits a landlord inquiry or contact message:
1. The submission is saved to the database
2. An email notification is sent to `NOTIFY_EMAIL` (default `parth.rudakia@hiveny.com`, set in `utils/mailer.js`), from `MAIL_FROM`
3. To change the recipient or sender, set `NOTIFY_EMAIL` / `MAIL_FROM` in the environment (Vercel dashboard for production)

Tenant applications (`/apply`) and applicant replies do **not** email the inbox; they are reviewed and answered on **Admin → Applications**. The applicant still gets a confirmation email. Paid applications and Stripe Identity results still notify the inbox.

### Replying to applicants from the admin panel

On **Admin → Applications**, clicking **more** on a row opens the full application with a reply box. **Rewrite with AI** polishes the draft in the box (Claude via `ANTHROPIC_API_KEY`; the original is one click away with **Undo rewrite**). Replies are emailed to the applicant with `Reply-To: app-<id>-<token>@REPLY_DOMAIN`. When the applicant answers, Resend receives the email on that subdomain and calls `/webhooks/resend`; the reply is stored in `application_messages`, and the row gets a **"new reply"** badge and moves to the top of the list. No email is sent for replies; the badge is the notification. Opening the popup clears the badge.

One-time setup for inbound replies:
1. **Resend → Domains → Add domain** `reply.hiveny.com` (receiving). `hiveny.com` itself keeps its Microsoft 365 MX record, so a subdomain is required.
2. **Namecheap → Advanced DNS** → add the MX record Resend shows, on host `reply`.
3. **Resend → Webhooks → Add endpoint** `https://www.hiveny.com/webhooks/resend`, event `email.received`. Copy the signing secret into `RESEND_WEBHOOK_SECRET` on Vercel.

**Delete / Clear All are soft deletes.** Rows are hidden, not removed. If the applicant replies within a year the application reappears with a "new reply" badge; rows hidden for over a year are permanently purged (with their messages) the next time the Applications tab is opened. A reply that cannot be matched to any application (purged, or a bad address) is forwarded to `NOTIFY_EMAIL` instead of being dropped.

Until this is set up, replies still send fine; applicant answers just won't appear in the panel.

---

## Known Limitations

1. **Ephemeral file storage** — Files uploaded via the admin form don't persist on Railway. Use Google Drive links instead.
2. **No CSRF protection** — Forms don't have CSRF tokens. Consider adding `csurf` middleware.
3. **Single admin** — Only one admin account. Multi-user support would require role management.
4. **Single notification recipient** — All notifications go to one address (`NOTIFY_EMAIL`).
5. **No automated backups** — Railway PostgreSQL should be backed up periodically.

---

## Design System

### Colors
| Name | Hex | Usage |
|------|-----|-------|
| Ink | `#1a1a18` | Text, dark backgrounds |
| Cream | `#f5f2ed` | Page backgrounds |
| Warm | `#e8e3db` | Section backgrounds |
| Honey Gold | `#d4920b` | Accent color (badges, buttons, highlights) |
| Dark Honey | `#b87d09` | Hover states |

### Fonts
- **Headings:** Cormorant Garamond (serif)
- **Body:** DM Sans (sans-serif)
