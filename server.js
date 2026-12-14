require('dotenv').config({ path: '.env.local' });
require('dotenv').config();
const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const path = require('path');
const pool = require('./db/pool');
const { safeJson, buildSeo } = require('./utils/seo');
const { marketUrl } = require('./utils/markets');

const app = express();
const PORT = process.env.PORT || 3000;
app.disable('x-powered-by');

// Trust Railway's reverse proxy (needed for secure cookies over HTTPS)
app.set('trust proxy', 1);

// View engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.locals.safeJson = safeJson;
app.locals.marketUrl = marketUrl;

// Private application, API, webhook, and admin responses must never become
// search results, even if a crawler discovers one of their URLs elsewhere.
app.use((req, res, next) => {
  if (/^\/(admin|api|webhooks)(\/|$)/.test(req.path)) {
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  }
  next();
});

// Stripe webhooks must be mounted BEFORE the body parsers: signature
// verification needs the raw request body, which express.json() would consume.
app.use('/webhooks', require('./routes/stripeWebhook'));
// Resend inbound-mail webhook (applicant replies to admin messages). Also needs
// the raw body for signature verification, so it's mounted here as well.
app.use('/webhooks', require('./routes/resendWebhook'));

// Middleware
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
// On Vercel, /images and /favicon.svg are served by the CDN (see vercel.json)
// and never reach this function; this covers local dev and Railway.
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1d' }));

// Sessions
app.use(session({
  store: new PgSession({ pool, createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || 'hive-dev-secret-change-in-production',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    secure: process.env.NODE_ENV === 'production'
  }
}));

// Auto-migrate: add any new columns on startup (idempotent)
(async () => {
  try {
    const migrations = [
      `ALTER TABLE listings ALTER COLUMN bathrooms TYPE NUMERIC(3,1)`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS floor VARCHAR(50)`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS min_stay INTEGER DEFAULT 30`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS pet_policy TEXT`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS smoking_allowed BOOLEAN DEFAULT FALSE`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS events_allowed BOOLEAN DEFAULT FALSE`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS building_amenities TEXT[] DEFAULT '{}'`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS highlights TEXT`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS video_url VARCHAR(500)`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS bed_type VARCHAR(50)`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS address VARCHAR(300)`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS transit TEXT`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS floor_plan_image VARCHAR(500)`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS location VARCHAR(100) DEFAULT 'New York'`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS location_description TEXT`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS show_booking BOOLEAN DEFAULT TRUE`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS property_type VARCHAR(50)`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS key_amenities TEXT[] DEFAULT '{}'`,
      `CREATE TABLE IF NOT EXISTS bookings (
        id SERIAL PRIMARY KEY,
        listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
        guest_name VARCHAR(200),
        check_in DATE NOT NULL,
        check_out DATE NOT NULL,
        notes TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS applications (
        id SERIAL PRIMARY KEY,
        full_name VARCHAR(200) NOT NULL,
        email VARCHAR(200) NOT NULL,
        phone VARCHAR(50),
        about TEXT,
        social_media TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS landlord_inquiries (
        id SERIAL PRIMARY KEY,
        full_name VARCHAR(200) NOT NULL,
        email VARCHAR(200) NOT NULL,
        phone VARCHAR(100),
        property_location VARCHAR(300),
        num_units VARCHAR(50),
        property_type VARCHAR(50),
        message TEXT,
        referral_source VARCHAR(200),
        created_at TIMESTAMP DEFAULT NOW()
      )`,
      // Paid tenant applications ($20 fee, collected via Stripe Checkout).
      // `answers` holds the (to-be-finalized) application form fields as JSON so
      // new questions can be added without further migrations.
      `CREATE TABLE IF NOT EXISTS tenant_applications (
        id SERIAL PRIMARY KEY,
        full_name VARCHAR(200) NOT NULL,
        email VARCHAR(200) NOT NULL,
        phone VARCHAR(50),
        answers JSONB DEFAULT '{}'::jsonb,
        amount_cents INTEGER NOT NULL DEFAULT 2000,
        currency VARCHAR(10) NOT NULL DEFAULT 'usd',
        payment_status VARCHAR(20) NOT NULL DEFAULT 'pending',
        stripe_session_id VARCHAR(255),
        stripe_payment_intent VARCHAR(255),
        paid_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW()
      )`,
      `CREATE INDEX IF NOT EXISTS tenant_applications_session_idx ON tenant_applications (stripe_session_id)`,
      // Stripe Identity verification of the applicant's government ID.
      // `identity_status` mirrors the VerificationSession status ('not_started'
      // until the applicant opens the hosted flow), updated by the webhook.
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS identity_session_id VARCHAR(255)`,
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS identity_status VARCHAR(30) NOT NULL DEFAULT 'not_started'`,
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS identity_verified_at TIMESTAMP`,
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS identity_last_error TEXT`,
      `CREATE INDEX IF NOT EXISTS tenant_applications_identity_idx ON tenant_applications (identity_session_id)`,
      // Invite-only applications (/apply-now?invite=TOKEN): the portal invite,
      // the applicant's lease dates, and a copy of the room shown on the form
      // for admin (the portal keeps the real rent and deposit). agreement_*
      // tracks the portal sending the agreement after payment, see
      // utils/tenantApplication.js: NULL without an invite, else 'pending',
      // 'sending', 'sent' or 'failed'.
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS invite_token VARCHAR(128)`,
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS lease_start DATE`,
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS lease_end DATE`,
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS invite_room_label VARCHAR(100)`,
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS invite_neighborhood VARCHAR(100)`,
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS invite_rent NUMERIC(10,2)`,
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS agreement_status VARCHAR(20)`,
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS agreement_error TEXT`,
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS agreement_request_id VARCHAR(64)`,
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS agreement_attempts INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS agreement_claimed_at TIMESTAMP`,
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS agreement_sent_at TIMESTAMP`,
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS agreement_email_differs BOOLEAN`,
      // NJ room picked from the Apply Now dropdown (the portal room id). Like
      // an invite, it queues the automatic agreement once the fee is paid.
      `ALTER TABLE tenant_applications ADD COLUMN IF NOT EXISTS portal_room_id VARCHAR(64)`,
      `CREATE INDEX IF NOT EXISTS tenant_applications_agreement_idx ON tenant_applications (agreement_status) WHERE agreement_status IS NOT NULL`,
      // Which listing an /apply inquiry came from (via the listing page's "Join the waitlist"),
      // so the admin Applications tab can link straight to the property.
      `ALTER TABLE applications ADD COLUMN IF NOT EXISTS listing_id INTEGER`,
      // Admin <-> applicant email thread. `reply_token` makes the per-application
      // inbound address (app-<id>-<token>@REPLY_DOMAIN) unguessable.
      `ALTER TABLE applications ADD COLUMN IF NOT EXISTS reply_token VARCHAR(32)`,
      // Soft delete: Delete / Clear All hide rows; a late applicant reply restores
      // them; rows hidden for over a year are purged when the tab is opened.
      `ALTER TABLE applications ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP`,
      // General /contact messages land in the Applications tab too. `source`
      // says which form a row came from ('application' | 'contact') and
      // `subject` holds the contact form's subject line.
      `ALTER TABLE applications ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'application'`,
      `ALTER TABLE applications ADD COLUMN IF NOT EXISTS subject VARCHAR(300)`,
      // When the admin first opened the application popup (NULL = never opened,
      // shown as "New"). Backfilled once, when the column is first added, so
      // rows from before this shipped count as already opened.
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                         WHERE table_name = 'applications' AND column_name = 'opened_at') THEN
           ALTER TABLE applications ADD COLUMN opened_at TIMESTAMP;
           UPDATE applications SET opened_at = created_at;
         END IF;
       END $$`,
      // Same "New until seen" marker for the paid-applications and landlord-inquiry tabs.
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                         WHERE table_name = 'tenant_applications' AND column_name = 'opened_at') THEN
           ALTER TABLE tenant_applications ADD COLUMN opened_at TIMESTAMP;
           UPDATE tenant_applications SET opened_at = created_at;
         END IF;
       END $$`,
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                         WHERE table_name = 'landlord_inquiries' AND column_name = 'opened_at') THEN
           ALTER TABLE landlord_inquiries ADD COLUMN opened_at TIMESTAMP;
           UPDATE landlord_inquiries SET opened_at = created_at;
         END IF;
       END $$`,
      // Landlord inquiries flagged by utils/spamCheck: saved, emailed with a
      // tagged subject but not confirmed to the sender, and hidden on the
      // admin tab unless the Spam toggle is on.
      `ALTER TABLE landlord_inquiries ADD COLUMN IF NOT EXISTS is_spam BOOLEAN NOT NULL DEFAULT FALSE`,
      `ALTER TABLE landlord_inquiries ADD COLUMN IF NOT EXISTS spam_reason TEXT`,
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                         WHERE table_name = 'bookings' AND column_name = 'opened_at') THEN
           ALTER TABLE bookings ADD COLUMN opened_at TIMESTAMP;
           UPDATE bookings SET opened_at = created_at;
         END IF;
       END $$`,
      `CREATE TABLE IF NOT EXISTS application_messages (
        id SERIAL PRIMARY KEY,
        application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        direction VARCHAR(3) NOT NULL,
        subject VARCHAR(300),
        body_text TEXT,
        from_email VARCHAR(200),
        message_id VARCHAR(300),
        resend_id VARCHAR(100),
        read_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS application_messages_resend_idx ON application_messages (resend_id)`,
      `CREATE INDEX IF NOT EXISTS application_messages_app_idx ON application_messages (application_id, created_at)`,
      // Forgot-password flow: a hashed single-use reset token + expiry.
      `ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS reset_token_hash VARCHAR(64)`,
      `ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS reset_token_expires TIMESTAMP`,
      // Rooms synced from the portal (utils/roomSync.js). source 'portal' marks
      // them; hidden_reason holds a room back (e.g. no photos yet). Never holds
      // a street address, unit number or building name.
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS portal_room_id VARCHAR(64)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS listings_portal_room_id_key ON listings (portal_room_id)`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS source VARCHAR(20)`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS synced_at TIMESTAMP`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS hidden_reason VARCHAR(50)`,
      `ALTER TABLE listings ADD COLUMN IF NOT EXISTS private_bath BOOLEAN`,
      // Drive photos already copied into the bucket, so each is copied once.
      `CREATE TABLE IF NOT EXISTS room_sync_photos (
        drive_file_id VARCHAR(128) PRIMARY KEY,
        url TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      )`,
      // Single row: the lock that keeps two syncs from overlapping, and the
      // last run's result for the admin panel.
      `CREATE TABLE IF NOT EXISTS room_sync_state (
        id INTEGER PRIMARY KEY,
        running_since TIMESTAMP,
        last_started_at TIMESTAMP,
        last_finished_at TIMESTAMP,
        last_result JSONB
      )`
    ];
    // Every cold start used to re-run all ~50 statements. Instead, record a
    // hash of the migration list and skip when the database already has it,
    // so a warm schema costs two cheap queries per cold start.
    const hash = require('crypto').createHash('sha256').update(migrations.join('\n')).digest('hex');
    await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations_hash (id INTEGER PRIMARY KEY, hash VARCHAR(64) NOT NULL, applied_at TIMESTAMP DEFAULT NOW())`);
    const { rows } = await pool.query('SELECT hash FROM schema_migrations_hash WHERE id = 1');
    if (rows[0] && rows[0].hash === hash) return;
    for (const sql of migrations) {
      await pool.query(sql);
    }
    await pool.query(
      `INSERT INTO schema_migrations_hash (id, hash) VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET hash = EXCLUDED.hash, applied_at = NOW()`,
      [hash]
    );
    console.log('Database migrations applied.');
  } catch (err) {
    console.error('Migration warning:', err.message);
  }
})();

// Public-facing, anonymized listing title — never exposes the building name
// (which is kept privately in `listing.title`). Deterministic per building so
// every room in the same unit shows the same title, while different buildings
// get different descriptors, keeping titles distinct within a city.
app.locals.publicTitle = function (listing) {
  if (!listing) return '';
  // Rooms synced from the portal already carry a public title
  // ("Room 3 in Journal Square"); see utils/roomSync.js.
  if (listing.source === 'portal' && listing.title) return listing.title;
  const neighborhood = (listing.neighborhood && String(listing.neighborhood).trim())
    || (listing.city && String(listing.city).trim()) || 'the city';
  const beds = parseInt(listing.bedrooms, 10);
  const bedLabel = (!beds || beds <= 0) ? 'Studio' : beds + 'BR';
  const type = (listing.property_type && String(listing.property_type).trim()) || 'apartment';
  const ADJ = ['luxury', 'modern', 'boutique', 'elegant', 'designer', 'sunlit',
               'stylish', 'chic', 'contemporary', 'serene'];
  const seed = String(listing.title || '') + '|' + String(listing.city || '');
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (Math.imul(h, 31) + seed.charCodeAt(i)) >>> 0;
  const adj = ADJ[h % ADJ.length];
  const article = /^[aeiou]/i.test(adj) ? 'an' : 'a';
  return `${bedLabel} in ${article} ${adj} ${type} in ${neighborhood}`;
};

// Short facts for a room synced from the portal, shown on cards and the
// listing page: ["Private room", "Shared bath", "Available Dec 15"].
app.locals.roomFacts = function (listing) {
  const facts = ['Private room', listing.private_bath ? 'Private bath' : 'Shared bath'];
  const from = listing.available_from ? new Date(listing.available_from) : null;
  facts.push(from && from > new Date()
    ? 'Available ' + from.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    : 'Available now');
  return facts;
};

// Google Maps JS API key for the approximate-area map (empty => iframe fallback).
app.locals.mapsApiKey = process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_API_KEY || '';

// Stripe publishable key for the client-side embedded Checkout (empty => the
// apply-now page shows a "payments not configured" notice instead of crashing).
app.locals.stripePublishableKey = process.env.STRIPE_PUBLISHABLE_KEY || '';
// The tenant application fee, in cents. Single source of truth for server + view.
app.locals.applicationFeeCents = parseInt(process.env.APPLICATION_FEE_CENTS || '2000', 10);

// Routes
app.use('/', require('./routes/public'));
app.use('/admin', require('./routes/admin'));
app.use('/api', require('./routes/api'));

app.use((req, res) => {
  res.status(404).render('public/404', {
    seo: buildSeo(req, {
      title: 'Page Not Found | Hive',
      description: 'The page you requested could not be found. Browse available furnished apartments or return to the Hive homepage.',
      canonicalPath: req.path,
      noindex: true
    })
  });
});

// Start a long-running server only when invoked directly (local dev, Railway).
// On Vercel the app is imported by api/index.js and served as a serverless function.
if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
  });
}

module.exports = app;
