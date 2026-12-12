const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const rateLimit = require('express-rate-limit');
const pool = require('../db/pool');
const { parseSocialLink } = require('../utils/socialLink');
const { requireAdmin, safeReturnTo } = require('../middleware/auth');
const { storeImage, signedPrivateUrl } = require('../utils/storage');
const { sendMail, replyAddress, NOTIFY_EMAIL } = require('../utils/mailer');
const PgRateLimitStore = require('../utils/pgRateLimitStore');
const { rewriteReply, rewriteEnabled } = require('../utils/rewrite');
const { processPendingAgreements } = require('../utils/tenantApplication');
const { roomSyncConfig, runRoomSync } = require('../utils/roomSync');
const { roomHiddenReason } = require('../utils/listingVisibility');
const Anthropic = require('@anthropic-ai/sdk');

// --- Multer config for image uploads ---
// Files are kept in memory, then handed to storeImage() which writes them to
// Supabase Storage in production (Vercel) or to local disk in development.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB max
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|webp|gif|svg/;
    const ext = allowed.test(path.extname(file.originalname).toLowerCase());
    const mime = allowed.test(file.mimetype);
    if (ext || mime) return cb(null, true);
    cb(new Error('Only image files (JPEG, PNG, WebP, GIF, SVG) are allowed.'));
  }
});

// --- Auth Routes ---

// Bare /admin -> send to the dashboard if signed in, otherwise the login page.
router.get('/', (req, res) => {
  res.redirect(req.session && req.session.adminId ? '/admin/dashboard' : '/admin/login');
});

router.get('/login', (req, res) => {
  if (req.session && req.session.adminId) {
    return res.redirect('/admin/dashboard');
  }
  res.render('admin/login', { error: null });
});

router.post('/login', async (req, res) => {
  const { email, password } = req.body;
  try {
    const { rows } = await pool.query('SELECT * FROM admin_users WHERE email = $1', [email]);
    if (rows.length === 0) {
      return res.render('admin/login', { error: 'Invalid email or password.' });
    }
    const admin = rows[0];
    const match = await bcrypt.compare(password, admin.password_hash);
    if (!match) {
      return res.render('admin/login', { error: 'Invalid email or password.' });
    }
    const returnTo = safeReturnTo(req.session.returnTo);
    delete req.session.returnTo;
    req.session.adminId = admin.id;
    req.session.adminName = admin.name;
    res.redirect(returnTo || '/admin/dashboard');
  } catch (err) {
    console.error('Login error:', err);
    res.render('admin/login', { error: 'Something went wrong. Please try again.' });
  }
});

router.get('/logout', (req, res) => {
  req.session.destroy(() => {
    res.redirect('/admin/login');
  });
});

// --- Forgot / Reset Password ---
// The reset link is ALWAYS emailed to the site owner (NOTIFY_EMAIL), never to
// the address typed into the form, so this can't be abused to hijack the
// account or to relay mail to arbitrary addresses. Tokens are single-use,
// stored only as a SHA-256 hash, and expire after 1 hour.

const RESET_TOKEN_TTL_MINUTES = 60;

// Tight cap: a public endpoint that triggers outbound email.
const forgotLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  store: new PgRateLimitStore({ prefix: 'admin-forgot', windowMs: 15 * 60 * 1000 }),
  handler: (req, res) => res.status(429).render('admin/forgot', {
    sent: false,
    error: 'Too many reset requests. Please wait a few minutes and try again.'
  })
});

// Looks up the admin a valid, unexpired reset token belongs to.
async function findAdminByResetToken(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const { rows } = await pool.query(
    `SELECT id, email, name FROM admin_users
      WHERE reset_token_hash = $1 AND reset_token_expires > NOW()`,
    [tokenHash]
  );
  return rows[0] || null;
}

router.get('/forgot', (req, res) => {
  res.render('admin/forgot', { sent: false, error: null });
});

router.post('/forgot', forgotLimiter, async (req, res) => {
  const email = (req.body.email || '').trim();
  try {
    const { rows } = await pool.query(
      'SELECT id, email FROM admin_users WHERE lower(email) = lower($1)', [email]
    );
    if (rows.length > 0) {
      const admin = rows[0];
      const token = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      await pool.query(
        `UPDATE admin_users
            SET reset_token_hash = $1,
                reset_token_expires = NOW() + ($2 || ' minutes')::interval
          WHERE id = $3`,
        [tokenHash, String(RESET_TOKEN_TTL_MINUTES), admin.id]
      );
      const resetUrl = `${req.protocol}://${req.get('host')}/admin/reset?token=${token}`;
      try {
        await sendMail({
          to: NOTIFY_EMAIL,
          subject: 'Hive Admin — password reset link',
          html: `
            <div style="font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #1a1a18;">
              <h2>Reset the Hive admin password</h2>
              <p style="line-height:1.6;color:#444;">A password reset was requested for <strong>${admin.email}</strong> on the Hive admin panel.</p>
              <p style="line-height:1.6;color:#444;"><a href="${resetUrl}" style="color:#b87d09;">Set a new password</a> — this link works once and expires in ${RESET_TOKEN_TTL_MINUTES} minutes.</p>
              <p style="margin-top:20px;color:#888;font-size:12px;">If you didn't request this, you can ignore this email — the current password still works.</p>
            </div>`
        });
      } catch (mailErr) {
        console.error('[mail] Failed to send password-reset email:', mailErr.message);
      }
    }
    // Same response whether or not the account exists — don't leak which
    // emails have admin accounts.
    res.render('admin/forgot', { sent: true, error: null });
  } catch (err) {
    console.error('Forgot-password error:', err);
    res.render('admin/forgot', { sent: false, error: 'Something went wrong. Please try again.' });
  }
});

router.get('/reset', async (req, res) => {
  try {
    const admin = await findAdminByResetToken(req.query.token);
    res.render('admin/reset', { valid: !!admin, token: admin ? req.query.token : null, error: null });
  } catch (err) {
    console.error('Reset-page error:', err);
    res.render('admin/reset', { valid: false, token: null, error: null });
  }
});

router.post('/reset', async (req, res) => {
  const { token, new_password, confirm_password } = req.body;
  const render = (opts) => res.render('admin/reset', Object.assign(
    { valid: true, token, error: null }, opts
  ));
  try {
    const admin = await findAdminByResetToken(token);
    if (!admin) {
      return res.render('admin/reset', { valid: false, token: null, error: null });
    }
    if (!new_password || new_password.length < 8) {
      return render({ error: 'New password must be at least 8 characters.' });
    }
    if (new_password !== confirm_password) {
      return render({ error: 'New password and confirmation do not match.' });
    }

    const newHash = await bcrypt.hash(new_password, 10);
    await pool.query(
      `UPDATE admin_users
          SET password_hash = $1, reset_token_hash = NULL, reset_token_expires = NULL
        WHERE id = $2`,
      [newHash, admin.id]
    );
    res.render('admin/login', { error: null, success: 'Password updated — sign in with your new password.' });
  } catch (err) {
    console.error('Reset-password error:', err);
    render({ error: 'Something went wrong. Please try again.' });
  }
});

// --- Account / Change Password ---

router.get('/account', requireAdmin, (req, res) => {
  res.render('admin/account', { adminName: req.session.adminName, error: null, success: null });
});

router.post('/account/password', requireAdmin, async (req, res) => {
  const { current_password, new_password, confirm_password } = req.body;
  const render = (opts) => res.render('admin/account', Object.assign(
    { adminName: req.session.adminName, error: null, success: null }, opts
  ));

  try {
    if (!current_password || !new_password || !confirm_password) {
      return render({ error: 'All fields are required.' });
    }
    if (new_password.length < 8) {
      return render({ error: 'New password must be at least 8 characters.' });
    }
    if (new_password !== confirm_password) {
      return render({ error: 'New password and confirmation do not match.' });
    }

    const { rows } = await pool.query('SELECT * FROM admin_users WHERE id = $1', [req.session.adminId]);
    if (rows.length === 0) {
      return render({ error: 'Account not found.' });
    }
    const admin = rows[0];

    const match = await bcrypt.compare(current_password, admin.password_hash);
    if (!match) {
      return render({ error: 'Current password is incorrect.' });
    }
    if (await bcrypt.compare(new_password, admin.password_hash)) {
      return render({ error: 'New password must be different from your current password.' });
    }

    const newHash = await bcrypt.hash(new_password, 10);
    await pool.query('UPDATE admin_users SET password_hash = $1 WHERE id = $2', [newHash, admin.id]);
    return render({ success: 'Password updated successfully.' });
  } catch (err) {
    console.error('Password change error:', err);
    return render({ error: 'Something went wrong. Please try again.' });
  }
});

// --- Protected Admin Routes ---

const ROOM_HIDDEN_LABELS = {
  no_photos: 'No photos yet',
  no_price: 'No price',
  unknown_neighborhood: 'Neighborhood not mapped',
  coming_soon_market: 'Coming-soon market'
};

// Status for the "Rooms from the portal" panel: last sync, and which synced
// rooms are shown or hidden right now (same rules as the public pages).
async function roomSyncPanel() {
  const config = roomSyncConfig();
  const panel = { configured: config.enabled, missing: config.missing, state: null, shown: 0, hidden: [], error: null };
  try {
    const { rows: [state] } = await pool.query(
      'SELECT running_since, last_finished_at, last_result FROM room_sync_state WHERE id = 1'
    );
    panel.state = state || null;
    const { rows } = await pool.query(
      `SELECT title, location, status, hidden_reason FROM listings
        WHERE source = 'portal' AND status != 'rented' ORDER BY location, title`
    );
    for (const room of rows) {
      const reason = roomHiddenReason(room);
      if (reason) panel.hidden.push({ title: room.title, reason: ROOM_HIDDEN_LABELS[reason] || reason });
      else panel.shown++;
    }
  } catch (err) {
    // Before the first deploy's migrations run, the tables don't exist yet.
    panel.error = err.message;
  }
  return panel;
}

router.get('/dashboard', requireAdmin, async (req, res) => {
  const roomSync = await roomSyncPanel();
  try {
    const { rows: listings } = await pool.query(
      'SELECT * FROM listings ORDER BY sort_order ASC, created_at DESC'
    );
    res.render('admin/dashboard', {
      listings,
      roomSync,
      adminName: req.session.adminName,
      success: req.query.success || null
    });
  } catch (err) {
    console.error('Dashboard error:', err);
    res.render('admin/dashboard', { listings: [], roomSync, adminName: req.session.adminName, success: null });
  }
});

// --- Sync rooms from the portal now (same job as the daily cron) ---
router.post('/listings/sync-rooms', requireAdmin, async (req, res) => {
  let message;
  try {
    const result = await runRoomSync();
    if (result.skipped === 'not configured') {
      message = `Room sync is off: set ${result.missing.join(' and ')}.`;
    } else if (result.skipped) {
      message = 'A room sync is already running. Try again in a minute.';
    } else if (!result.ok) {
      message = `Room sync failed: ${result.error}`;
    } else {
      message = `Room sync done: ${result.shown} shown, ${result.hidden.length} hidden, ` +
        `${result.photos.copied} photo(s) copied.` +
        (result.photos.pending ? ` ${result.photos.pending} photo(s) still to copy: press Sync rooms now again.` : '');
    }
  } catch (err) {
    console.error('Room sync error:', err);
    message = 'Room sync failed. See the server log.';
  }
  res.redirect('/admin/dashboard?success=' + encodeURIComponent(message));
});

// --- Reorder listings (drag-and-drop) ---
router.post('/listings/reorder', requireAdmin, async (req, res) => {
  try {
    const { order } = req.body;
    if (!order || !Array.isArray(order)) {
      return res.status(400).json({ error: 'Invalid order data' });
    }
    for (const item of order) {
      await pool.query('UPDATE listings SET sort_order = $1 WHERE id = $2', [item.sort_order, item.id]);
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Reorder error:', err);
    res.status(500).json({ error: 'Failed to reorder listings' });
  }
});

router.get('/listings/new', requireAdmin, (req, res) => {
  res.render('admin/listing-form', {
    listing: null,
    bookings: [],
    adminName: req.session.adminName,
    error: null
  });
});

router.post('/listings', requireAdmin, upload.fields([{ name: 'image_files', maxCount: 10 }, { name: 'floor_plan_file', maxCount: 1 }]), async (req, res) => {
  const {
    title, location, neighborhood, city, state, bedrooms, bathrooms,
    sqft, price_monthly, status, available_from, available_to,
    description, amenities, amenities_custom, featured, sort_order, existing_images,
    floor, min_stay, pet_policy, smoking_allowed, events_allowed,
    building_amenities_list, building_amenities_custom, highlights, video_url, bed_type, address, transit,
    floor_plan_image, image_order, location_description, show_booking, property_type
  } = req.body;

  try {
    // Combine checked amenities with custom ones
    const checkedAmenities = amenities ? (Array.isArray(amenities) ? amenities : [amenities]) : [];
    const customAmenities = amenities_custom ? amenities_custom.split(',').map(s => s.trim()).filter(Boolean) : [];
    const amenitiesArr = checkedAmenities.concat(customAmenities);

    const checkedBuildingAmenities = building_amenities_list ? (Array.isArray(building_amenities_list) ? building_amenities_list : [building_amenities_list]) : [];
    const customBuildingAmenities = building_amenities_custom ? building_amenities_custom.split(',').map(s => s.trim()).filter(Boolean) : [];
    const buildingAmenitiesArr = checkedBuildingAmenities.concat(customBuildingAmenities);

    // Build ordered images array using image_order from drag-and-drop
    const imageFiles = req.files && req.files['image_files'] ? req.files['image_files'] : [];
    const urlImages = existing_images ? (Array.isArray(existing_images) ? existing_images : [existing_images]).filter(Boolean) : [];
    const newUploads = await Promise.all(imageFiles.map(f => storeImage(f)));
    let imagesArr = [];

    // Handle floor plan file upload
    const floorPlanFiles = req.files && req.files['floor_plan_file'] ? req.files['floor_plan_file'] : [];
    let finalFloorPlan = floor_plan_image || null;
    if (floorPlanFiles.length > 0) {
      finalFloorPlan = await storeImage(floorPlanFiles[0]);
    }

    if (image_order) {
      try {
        const order = JSON.parse(image_order);
        order.forEach(function(identifier) {
          if (typeof identifier === 'string' && identifier.startsWith('file:')) {
            const fileIndex = parseInt(identifier.split(':')[1], 10);
            if (newUploads[fileIndex]) imagesArr.push(newUploads[fileIndex]);
          } else if (typeof identifier === 'string' && identifier.length > 0) {
            if (urlImages.includes(identifier)) imagesArr.push(identifier);
          }
        });
      } catch (e) {
        console.error('image_order parse error:', e);
        imagesArr = urlImages.concat(newUploads);
      }
    } else {
      imagesArr = urlImages.concat(newUploads);
    }

    await pool.query(`
      INSERT INTO listings (
        title, location, neighborhood, city, state, bedrooms, bathrooms, sqft, price_monthly,
        status, available_from, available_to, description, amenities, images,
        featured, sort_order, floor, min_stay, pet_policy, smoking_allowed,
        events_allowed, building_amenities, highlights, video_url, bed_type, address, transit,
        floor_plan_image, location_description, show_booking, property_type
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32)
    `, [
      title, location || 'New York', neighborhood, city, state || 'NY',
      parseInt(bedrooms) || 0, parseFloat(bathrooms) || 1,
      sqft ? parseInt(sqft) : null, parseInt(price_monthly),
      status || 'coming_soon',
      available_from || null, available_to || null,
      description || null, amenitiesArr, imagesArr,
      featured === 'on' || featured === 'true', parseInt(sort_order) || 0,
      floor || null, min_stay ? parseInt(min_stay) : 30,
      pet_policy || null,
      smoking_allowed === 'on' || smoking_allowed === 'true',
      events_allowed === 'on' || events_allowed === 'true',
      buildingAmenitiesArr, highlights || null, video_url || null,
      bed_type || null, address || null, transit || null,
      finalFloorPlan, location_description || null,
      show_booking === 'on' || show_booking === 'true',
      property_type || null
    ]);

    res.redirect('/admin/dashboard?success=Listing created successfully');
  } catch (err) {
    console.error('Create listing error:', err);
    res.render('admin/listing-form', {
      listing: req.body,
      bookings: [],
      adminName: req.session.adminName,
      error: 'Failed to create listing. Please try again.'
    });
  }
});

router.get('/listings/:id/edit', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM listings WHERE id = $1', [req.params.id]);
    if (rows.length === 0) {
      return res.redirect('/admin/dashboard');
    }
    const { rows: bookings } = await pool.query(
      'SELECT * FROM bookings WHERE listing_id = $1 ORDER BY check_in ASC', [req.params.id]
    );
    // Convert deprecated Drive uc?export URLs to thumbnail format
    const fixUrl = (url) => {
      if (!url) return url;
      const m = url.match(/drive\.google\.com\/(?:uc\?export=view&id=|thumbnail\?id=)([a-zA-Z0-9_-]+)/);
      return m ? `https://lh3.googleusercontent.com/d/${m[1]}=w2000` : url;
    };
    const listing = rows[0];
    if (listing.images) listing.images = listing.images.map(fixUrl);
    if (listing.floor_plan_image) listing.floor_plan_image = fixUrl(listing.floor_plan_image);

    res.render('admin/listing-form', {
      listing,
      bookings: bookings,
      adminName: req.session.adminName,
      error: null
    });
  } catch (err) {
    console.error('Edit listing error:', err);
    res.redirect('/admin/dashboard');
  }
});

router.post('/listings/:id', requireAdmin, upload.fields([{ name: 'image_files', maxCount: 10 }, { name: 'floor_plan_file', maxCount: 1 }]), async (req, res) => {
  const {
    title, location, neighborhood, city, state, bedrooms, bathrooms,
    sqft, price_monthly, status, available_from, available_to,
    description, amenities, amenities_custom, featured, sort_order, existing_images,
    floor, min_stay, pet_policy, smoking_allowed, events_allowed,
    building_amenities_list, building_amenities_custom, highlights, video_url, bed_type, address, transit,
    floor_plan_image, image_order, location_description, show_booking, property_type
  } = req.body;

  try {
    // Combine checked amenities with custom ones
    const checkedAmenities = amenities ? (Array.isArray(amenities) ? amenities : [amenities]) : [];
    const customAmenitiesList = amenities_custom ? amenities_custom.split(',').map(s => s.trim()).filter(Boolean) : [];
    const amenitiesArr = checkedAmenities.concat(customAmenitiesList);

    const checkedBuildingAmenities = building_amenities_list ? (Array.isArray(building_amenities_list) ? building_amenities_list : [building_amenities_list]) : [];
    const customBuildingAmenitiesList = building_amenities_custom ? building_amenities_custom.split(',').map(s => s.trim()).filter(Boolean) : [];
    const buildingAmenitiesArr = checkedBuildingAmenities.concat(customBuildingAmenitiesList);

    // Build ordered images array using image_order from drag-and-drop
    const imageFiles = req.files && req.files['image_files'] ? req.files['image_files'] : [];
    const urlImages = existing_images ? (Array.isArray(existing_images) ? existing_images : [existing_images]).filter(Boolean) : [];
    const newUploads = await Promise.all(imageFiles.map(f => storeImage(f)));
    let imagesArr = [];

    // Handle floor plan file upload
    const floorPlanFiles = req.files && req.files['floor_plan_file'] ? req.files['floor_plan_file'] : [];
    let finalFloorPlan = floor_plan_image || null;
    if (floorPlanFiles.length > 0) {
      finalFloorPlan = await storeImage(floorPlanFiles[0]);
    }

    if (image_order) {
      try {
        const order = JSON.parse(image_order);
        order.forEach(function(identifier) {
          if (typeof identifier === 'string' && identifier.startsWith('file:')) {
            const fileIndex = parseInt(identifier.split(':')[1], 10);
            if (newUploads[fileIndex]) imagesArr.push(newUploads[fileIndex]);
          } else if (typeof identifier === 'string' && identifier.length > 0) {
            if (urlImages.includes(identifier)) imagesArr.push(identifier);
          }
        });
      } catch (e) {
        console.error('image_order parse error:', e);
        imagesArr = urlImages.concat(newUploads);
      }
    } else {
      imagesArr = urlImages.concat(newUploads);
    }

    await pool.query(`
      UPDATE listings SET
        title = $1, location = $2, neighborhood = $3, city = $4, state = $5,
        bedrooms = $6, bathrooms = $7, sqft = $8, price_monthly = $9,
        status = $10, available_from = $11, available_to = $12,
        description = $13, amenities = $14, images = $15,
        featured = $16, sort_order = $17,
        floor = $18, min_stay = $19, pet_policy = $20,
        smoking_allowed = $21, events_allowed = $22,
        building_amenities = $23, highlights = $24,
        video_url = $25, bed_type = $26, address = $27, transit = $28,
        floor_plan_image = $29, location_description = $30,
        show_booking = $31, property_type = $32,
        updated_at = NOW()
      WHERE id = $33
    `, [
      title, location || 'New York', neighborhood, city, state || 'NY',
      parseInt(bedrooms) || 0, parseFloat(bathrooms) || 1,
      sqft ? parseInt(sqft) : null, parseInt(price_monthly),
      status || 'coming_soon',
      available_from || null, available_to || null,
      description || null, amenitiesArr, imagesArr,
      featured === 'on' || featured === 'true', parseInt(sort_order) || 0,
      floor || null, min_stay ? parseInt(min_stay) : 30,
      pet_policy || null,
      smoking_allowed === 'on' || smoking_allowed === 'true',
      events_allowed === 'on' || events_allowed === 'true',
      buildingAmenitiesArr, highlights || null, video_url || null,
      bed_type || null, address || null, transit || null,
      finalFloorPlan, location_description || null,
      show_booking === 'on' || show_booking === 'true',
      property_type || null,
      req.params.id
    ]);

    res.redirect('/admin/dashboard?success=Listing updated successfully');
  } catch (err) {
    console.error('Update listing error:', err);
    const { rows } = await pool.query('SELECT * FROM listings WHERE id = $1', [req.params.id]);
    const { rows: bookings } = await pool.query(
      'SELECT * FROM bookings WHERE listing_id = $1 ORDER BY check_in ASC', [req.params.id]
    ).catch(() => ({ rows: [] }));
    res.render('admin/listing-form', {
      listing: rows[0] || req.body,
      bookings: bookings,
      adminName: req.session.adminName,
      error: 'Failed to update listing. Please try again.'
    });
  }
});

router.post('/listings/:id/delete', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM listings WHERE id = $1', [req.params.id]);
    res.redirect('/admin/dashboard?success=Listing deleted');
  } catch (err) {
    console.error('Delete listing error:', err);
    res.redirect('/admin/dashboard');
  }
});

// --- Applications Tab ---
// Rows with unread applicant replies float to the top (newest reply first),
// then everything else newest-submission first.
const APPLICATIONS_SQL = `
  SELECT a.*, COALESCE(m.unread, 0)::int AS unread_count, m.last_in_at
    FROM applications a
    LEFT JOIN (
      SELECT application_id,
             COUNT(*) FILTER (WHERE direction = 'in' AND read_at IS NULL) AS unread,
             MAX(created_at) FILTER (WHERE direction = 'in') AS last_in_at
        FROM application_messages
       GROUP BY application_id
    ) m ON m.application_id = a.id
   WHERE a.deleted_at IS NULL
   ORDER BY (COALESCE(m.unread, 0) > 0) DESC, m.last_in_at DESC NULLS LAST, a.created_at DESC`;

// Delete / Clear All only hide rows (soft delete) so a late applicant reply can
// still find and restore its application. Rows hidden for over a year are
// permanently removed (messages cascade) whenever the tab is opened; there is
// no long-running process on Vercel to schedule this elsewhere.
const PURGE_AFTER = '1 year';
async function purgeOldDeletedApplications() {
  const { rowCount } = await pool.query(
    `DELETE FROM applications WHERE deleted_at IS NOT NULL AND deleted_at < NOW() - INTERVAL '${PURGE_AFTER}'`
  );
  if (rowCount) console.log(`[applications] Purged ${rowCount} application(s) deleted over ${PURGE_AFTER} ago`);
}

router.get('/applications', requireAdmin, async (req, res) => {
  try {
    await purgeOldDeletedApplications().catch(err => console.error('Purge applications error:', err));
    const { rows: applications } = await pool.query(APPLICATIONS_SQL);
    // Resolve each application to a listing so the property is clickable.
    // New rows carry listing_id; older rows only have the public title text,
    // so fall back to matching that against the current listings.
    const { rows: listings } = await pool.query(
      'SELECT id, title, city, neighborhood, bedrooms, property_type, source FROM listings'
    );
    const byId = new Map(listings.map(l => [l.id, l]));
    const byTitle = new Map();
    for (const l of listings) {
      const t = req.app.locals.publicTitle(l);
      if (!byTitle.has(t)) byTitle.set(t, l);
    }
    for (const app of applications) {
      const match = (app.listing_id && byId.get(app.listing_id))
        || (app.property && byTitle.get(app.property.trim()))
        || null;
      app.listing_url = match ? `/properties/${match.id}` : null;
      app.listing_title = match ? match.title : null;
      // A sign-up from a room synced from the portal is a room request.
      app.room_request = !!(app.listing_id && byId.get(app.listing_id) && byId.get(app.listing_id).source === 'portal');
      // Older rows may hold non-Instagram/LinkedIn links; those render as-is.
      app.social = parseSocialLink(app.social_media);
    }
    const openId = /^\d+$/.test(String(req.query.open || '')) ? parseInt(req.query.open, 10) : null;
    res.render('admin/applications', {
      applications,
      openId,
      adminName: req.session.adminName
    });
  } catch (err) {
    console.error('Applications error:', err);
    res.render('admin/applications', { applications: [], openId: null, adminName: req.session.adminName });
  }
});

// --- Application reply thread (popup on the Applications tab) ---

const MESSAGE_COLS = 'id, direction, subject, body_text, from_email, read_at, created_at';

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Thread + application details for the popup.
router.get('/applications/:id/messages', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, full_name, email, phone, about, social_media, property, move_in, move_out, listing_id, source, subject, created_at,
              EXISTS (SELECT 1 FROM listings l WHERE l.id = applications.listing_id AND l.source = 'portal') AS room_request
         FROM applications WHERE id = $1`,
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ ok: false, error: 'Application not found' });
    const { rows: messages } = await pool.query(
      `SELECT ${MESSAGE_COLS} FROM application_messages WHERE application_id = $1 ORDER BY created_at ASC, id ASC`,
      [req.params.id]
    );
    // Opening the popup is what turns a "New" application into an opened one.
    await pool.query('UPDATE applications SET opened_at = NOW() WHERE id = $1 AND opened_at IS NULL', [req.params.id]);
    res.json({ ok: true, application: rows[0], messages });
  } catch (err) {
    console.error('Application messages error:', err);
    res.status(500).json({ ok: false, error: 'Could not load messages' });
  }
});

// Opening the popup clears the row's "new reply" badge.
router.post('/applications/:id/messages/read', requireAdmin, async (req, res) => {
  try {
    await pool.query(
      `UPDATE application_messages SET read_at = NOW()
        WHERE application_id = $1 AND direction = 'in' AND read_at IS NULL`,
      [req.params.id]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('Mark messages read error:', err);
    res.status(500).json({ ok: false });
  }
});

// Sends outbound email from the admin session; cap it so a hijacked session
// can't turn the panel into a relay.
const replyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  store: new PgRateLimitStore({ prefix: 'admin-reply', windowMs: 15 * 60 * 1000 }),
  handler: (req, res) => res.status(429).json({ ok: false, error: 'Too many replies sent. Please wait a few minutes and try again.' })
});

// "Rewrite with AI" in the reply popup: polishes the draft in the textarea.
const rewriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  store: new PgRateLimitStore({ prefix: 'admin-rewrite', windowMs: 15 * 60 * 1000 }),
  handler: (req, res) => res.status(429).json({ ok: false, error: 'Too many rewrites. Please wait a few minutes and try again.' })
});

router.post('/applications/:id/rewrite', requireAdmin, rewriteLimiter, async (req, res) => {
  const message = String((req.body && req.body.message) || '').replace(/\r\n?/g, '\n').trim();
  if (!message) return res.status(400).json({ ok: false, error: 'Write a draft first, then rewrite it.' });
  if (message.length > 5000) return res.status(400).json({ ok: false, error: 'Message is too long (max 5000 characters).' });
  if (!rewriteEnabled()) return res.status(503).json({ ok: false, error: 'AI rewrite is not configured (ANTHROPIC_API_KEY missing).' });

  try {
    const { rows } = await pool.query('SELECT full_name, property FROM applications WHERE id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ ok: false, error: 'Application not found' });
    const text = await rewriteReply({ message, applicantName: rows[0].full_name, property: rows[0].property });
    res.json({ ok: true, text });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) {
      console.error('[rewrite] Anthropic auth failed:', err.message);
      return res.status(503).json({ ok: false, error: 'AI rewrite is not configured correctly (invalid API key).' });
    }
    if (err instanceof Anthropic.RateLimitError) {
      return res.status(429).json({ ok: false, error: 'The AI service is busy. Please try again in a moment.' });
    }
    if (err instanceof Anthropic.APIError) {
      console.error('[rewrite] Anthropic API error:', err.status, err.message);
      return res.status(502).json({ ok: false, error: 'The AI service returned an error. Please try again.' });
    }
    console.error('[rewrite] Error:', err);
    res.status(500).json({ ok: false, error: err.message || 'Rewrite failed. Please try again.' });
  }
});

router.post('/applications/:id/reply', requireAdmin, replyLimiter, async (req, res) => {
  const message = String((req.body && req.body.message) || '').replace(/\r\n?/g, '\n').trim();
  if (!message) return res.status(400).json({ ok: false, error: 'Please write a message before sending.' });
  if (message.length > 5000) return res.status(400).json({ ok: false, error: 'Message is too long (max 5000 characters).' });

  try {
    const { rows } = await pool.query(
      'SELECT id, full_name, email, reply_token FROM applications WHERE id = $1',
      [req.params.id]
    );
    const app = rows[0];
    if (!app) return res.status(404).json({ ok: false, error: 'Application not found' });

    // The inbound address token is minted on first reply and never rotated,
    // so an applicant can answer any of our emails months later.
    if (!app.reply_token) {
      app.reply_token = crypto.randomBytes(8).toString('hex');
      await pool.query('UPDATE applications SET reply_token = $1 WHERE id = $2 AND reply_token IS NULL', [app.reply_token, app.id]);
      const fresh = await pool.query('SELECT reply_token FROM applications WHERE id = $1', [app.id]);
      app.reply_token = fresh.rows[0].reply_token;
    }

    // Thread onto the applicant's latest reply (In-Reply-To / References) so
    // their mail client keeps the conversation together.
    const { rows: inbound } = await pool.query(
      `SELECT subject, message_id FROM application_messages
        WHERE application_id = $1 AND direction = 'in' AND message_id IS NOT NULL
        ORDER BY created_at ASC, id ASC`,
      [app.id]
    );
    const last = inbound[inbound.length - 1];
    const baseSubject = 'Your Hive application';
    let subject = `Re: ${baseSubject}`;
    if (last && last.subject) {
      subject = /^re:/i.test(last.subject.trim()) ? last.subject.trim() : `Re: ${last.subject.trim()}`;
    }
    const headers = {};
    if (last) {
      headers['In-Reply-To'] = last.message_id;
      headers['References'] = inbound.map(m => m.message_id).join(' ');
    }

    const html = `
      <div style="font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #1a1a18;">
        <p style="line-height: 1.6; color: #1a1a18; white-space: pre-wrap;">${escapeHtml(message)}</p>
        <p style="line-height: 1.6; color: #444;">Warm regards,<br>Parth Rudakia<br>Hive · <a href="https://hiveny.com" style="color: #d4920b;">hiveny.com</a></p>
        <p style="margin-top: 20px; color: #888; font-size: 12px;">Reply to this email and it will reach us directly.</p>
      </div>`;

    let resendId = null;
    try {
      resendId = await sendMail({
        to: app.email,
        replyTo: replyAddress(app),
        subject,
        text: `${message}\n\nWarm regards,\nParth Rudakia\nHive · hiveny.com\n\nReply to this email and it will reach us directly.`,
        html,
        headers
      });
    } catch (mailErr) {
      console.error('[mail] Failed to send admin reply:', mailErr.message);
      return res.status(502).json({ ok: false, error: 'Email could not be sent. Please try again.' });
    }
    if (!process.env.RESEND_API_KEY) {
      return res.status(503).json({ ok: false, error: 'Email is not configured (RESEND_API_KEY missing).' });
    }

    const { rows: saved } = await pool.query(
      `INSERT INTO application_messages (application_id, direction, subject, body_text, from_email, resend_id)
       VALUES ($1, 'out', $2, $3, $4, $5)
       RETURNING ${MESSAGE_COLS}`,
      [app.id, subject, message, process.env.MAIL_FROM || null, resendId]
    );
    res.json({ ok: true, message: saved[0] });
  } catch (err) {
    console.error('Application reply error:', err);
    res.status(500).json({ ok: false, error: 'Something went wrong. Please try again.' });
  }
});

router.post('/applications/clear-all', requireAdmin, async (req, res) => {
  try {
    await pool.query('UPDATE applications SET deleted_at = NOW() WHERE deleted_at IS NULL');
  } catch (err) {
    console.error('Clear applications error:', err);
  }
  res.redirect('/admin/applications');
});

// Row deletes are sent by a small fetch() script in the admin tables so the
// page doesn't reload; plain form posts (JS off) still get the redirect.
function isFetchDelete(req) {
  return req.get('X-Requested-With') === 'fetch';
}
function finishDelete(req, res, redirectTo, err) {
  if (isFetchDelete(req)) {
    return err ? res.status(500).json({ ok: false }) : res.json({ ok: true });
  }
  return res.redirect(redirectTo);
}

router.post('/applications/:id/delete', requireAdmin, async (req, res) => {
  try {
    await pool.query('UPDATE applications SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL', [req.params.id]);
    finishDelete(req, res, '/admin/applications');
  } catch (err) {
    console.error('Delete application error:', err);
    finishDelete(req, res, '/admin/applications', err);
  }
});

// --- Paid Applications Tab (tenant applications that paid the $20 fee) ---
router.get('/paid-applications', requireAdmin, async (req, res) => {
  try {
    const { rows: applications } = await pool.query(
      `SELECT * FROM tenant_applications
        WHERE payment_status = 'paid'
        ORDER BY paid_at DESC NULLS LAST, created_at DESC`
    );
    res.render('admin/paid-applications', { applications, adminName: req.session.adminName });
  } catch (err) {
    console.error('Paid applications error:', err);
    res.render('admin/paid-applications', { applications: [], adminName: req.session.adminName });
  }
});

// "New" marker: clicking a row, or "Mark all as seen", sets opened_at.
router.post('/paid-applications/seen-all', requireAdmin, async (req, res) => {
  try {
    await pool.query(`UPDATE tenant_applications SET opened_at = NOW() WHERE opened_at IS NULL AND payment_status = 'paid'`);
    res.json({ ok: true });
  } catch (err) {
    console.error('Mark paid applications seen error:', err);
    res.status(500).json({ ok: false });
  }
});
router.post('/paid-applications/:id/seen', requireAdmin, async (req, res) => {
  try {
    await pool.query('UPDATE tenant_applications SET opened_at = NOW() WHERE id = $1 AND opened_at IS NULL', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Mark paid application seen error:', err);
    res.status(500).json({ ok: false });
  }
});

// Stream a fresh, short-lived signed URL for an applicant's photo ID. The browser
// follows the redirect to view it; the raw private path never reaches the client.
router.get('/paid-applications/:id/id/:side', requireAdmin, async (req, res) => {
  try {
    const { id, side } = req.params;
    if (!['front', 'back'].includes(side)) return res.status(400).send('Invalid side');
    const { rows } = await pool.query('SELECT answers FROM tenant_applications WHERE id = $1', [id]);
    if (!rows.length) return res.status(404).send('Application not found');
    const objectPath = rows[0].answers && rows[0].answers['id_' + side + '_path'];
    if (!objectPath) return res.status(404).send('No ID on file');
    const url = await signedPrivateUrl(objectPath, 300); // 5-minute link
    if (!url) return res.status(404).send('ID unavailable');
    res.redirect(url);
  } catch (err) {
    console.error('ID view error:', err);
    res.status(500).send('Could not load ID');
  }
});

// Retry button for an invite application or picked NJ room whose agreement is
// pending or failed: queue it again and ask the portal right away.
router.post('/paid-applications/:id/retry-agreement', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.redirect('/admin/paid-applications');
  try {
    await pool.query(
      `UPDATE tenant_applications SET agreement_status = 'pending'
        WHERE id = $1 AND payment_status = 'paid' AND (invite_token IS NOT NULL OR portal_room_id IS NOT NULL)
          AND agreement_status IN ('pending', 'failed')`,
      [id]
    );
    await processPendingAgreements({ onlyId: id, limit: 1 });
  } catch (err) {
    console.error('Retry agreement error:', err);
  }
  res.redirect('/admin/paid-applications');
});

// Same idea for the bank statements and paystubs (by position in income_docs).
router.get('/paid-applications/:id/doc/:index', requireAdmin, async (req, res) => {
  try {
    const index = parseInt(req.params.index, 10);
    const { rows } = await pool.query('SELECT answers FROM tenant_applications WHERE id = $1', [req.params.id]);
    if (!rows.length) return res.status(404).send('Application not found');
    const docs = (rows[0].answers && rows[0].answers.income_docs) || [];
    const doc = Number.isInteger(index) ? docs[index] : null;
    if (!doc || !doc.path) return res.status(404).send('No document on file');
    const url = await signedPrivateUrl(doc.path, 300); // 5-minute link
    if (!url) return res.status(404).send('Document unavailable');
    res.redirect(url);
  } catch (err) {
    console.error('Document view error:', err);
    res.status(500).send('Could not load document');
  }
});

router.post('/paid-applications/:id/delete', requireAdmin, async (req, res) => {
  try {
    await pool.query(`DELETE FROM tenant_applications WHERE id = $1`, [req.params.id]);
    finishDelete(req, res, '/admin/paid-applications');
  } catch (err) {
    console.error('Delete paid application error:', err);
    finishDelete(req, res, '/admin/paid-applications', err);
  }
});

// --- Landlord Inquiries Tab ---
// Rows flagged as spam (see utils/spamCheck) are hidden unless ?spam=1, and
// never count toward the header total or "New" markers.
router.get('/landlord-inquiries', requireAdmin, async (req, res) => {
  const showSpam = req.query.spam === '1';
  try {
    const { rows: inquiries } = await pool.query(
      `SELECT * FROM landlord_inquiries ${showSpam ? '' : 'WHERE NOT is_spam '}ORDER BY created_at DESC`
    );
    const { rows: spam } = await pool.query(
      'SELECT COUNT(*)::int AS count FROM landlord_inquiries WHERE is_spam'
    );
    res.render('admin/landlord-inquiries', {
      inquiries,
      showSpam,
      spamCount: spam[0].count,
      adminName: req.session.adminName
    });
  } catch (err) {
    console.error('Landlord inquiries error:', err);
    res.render('admin/landlord-inquiries', { inquiries: [], showSpam, spamCount: 0, adminName: req.session.adminName });
  }
});

router.post('/landlord-inquiries/seen-all', requireAdmin, async (req, res) => {
  try {
    await pool.query('UPDATE landlord_inquiries SET opened_at = NOW() WHERE opened_at IS NULL');
    res.json({ ok: true });
  } catch (err) {
    console.error('Mark inquiries seen error:', err);
    res.status(500).json({ ok: false });
  }
});
router.post('/landlord-inquiries/:id/seen', requireAdmin, async (req, res) => {
  try {
    await pool.query('UPDATE landlord_inquiries SET opened_at = NOW() WHERE id = $1 AND opened_at IS NULL', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Mark inquiry seen error:', err);
    res.status(500).json({ ok: false });
  }
});

router.post('/landlord-inquiries/clear-all', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM landlord_inquiries');
  } catch (err) {
    console.error('Clear landlord inquiries error:', err);
  }
  res.redirect('/admin/landlord-inquiries');
});

router.post('/landlord-inquiries/:id/delete', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM landlord_inquiries WHERE id = $1', [req.params.id]);
    finishDelete(req, res, '/admin/landlord-inquiries');
  } catch (err) {
    console.error('Delete landlord inquiry error:', err);
    finishDelete(req, res, '/admin/landlord-inquiries', err);
  }
});

// --- Bookings Tab ---
router.get('/bookings', requireAdmin, async (req, res) => {
  try {
    const { rows: bookings } = await pool.query(
      `SELECT b.*, l.title AS listing_title
       FROM bookings b
       LEFT JOIN listings l ON b.listing_id = l.id
       ORDER BY b.check_in DESC`
    );
    res.render('admin/bookings', {
      bookings,
      adminName: req.session.adminName
    });
  } catch (err) {
    console.error('Bookings error:', err);
    res.render('admin/bookings', { bookings: [], adminName: req.session.adminName });
  }
});

router.post('/bookings/seen-all', requireAdmin, async (req, res) => {
  try {
    await pool.query('UPDATE bookings SET opened_at = NOW() WHERE opened_at IS NULL');
    res.json({ ok: true });
  } catch (err) {
    console.error('Mark bookings seen error:', err);
    res.status(500).json({ ok: false });
  }
});
router.post('/bookings/:id/seen', requireAdmin, async (req, res) => {
  try {
    await pool.query('UPDATE bookings SET opened_at = NOW() WHERE id = $1 AND opened_at IS NULL', [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Mark booking seen error:', err);
    res.status(500).json({ ok: false });
  }
});

router.post('/bookings/:id/delete', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM bookings WHERE id = $1', [req.params.id]);
    finishDelete(req, res, '/admin/bookings');
  } catch (err) {
    console.error('Delete booking error:', err);
    finishDelete(req, res, '/admin/bookings', err);
  }
});

// --- Bookings (from listing edit form) ---
router.post('/listings/:id/bookings', requireAdmin, async (req, res) => {
  const { guest_name, check_in, check_out, notes } = req.body;
  try {
    await pool.query(
      'INSERT INTO bookings (listing_id, guest_name, check_in, check_out, notes) VALUES ($1, $2, $3, $4, $5)',
      [req.params.id, guest_name || null, check_in, check_out, notes || null]
    );
    res.redirect('/admin/listings/' + req.params.id + '/edit?success=Booking added');
  } catch (err) {
    console.error('Add booking error:', err);
    res.redirect('/admin/listings/' + req.params.id + '/edit');
  }
});

router.post('/listings/:id/bookings/:bookingId/delete', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM bookings WHERE id = $1 AND listing_id = $2', [req.params.bookingId, req.params.id]);
    res.redirect('/admin/listings/' + req.params.id + '/edit?success=Booking removed');
  } catch (err) {
    console.error('Delete booking error:', err);
    res.redirect('/admin/listings/' + req.params.id + '/edit');
  }
});

// --- Google Drive Folder API ---
router.get('/api/drive-folder/:folderId', requireAdmin, async (req, res) => {
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    return res.json({ error: 'Google API key not configured. Add GOOGLE_API_KEY to your environment variables.' });
  }

  const folderId = req.params.folderId;
  const https = require('https');
  const apiUrl = `https://www.googleapis.com/drive/v3/files?q='${folderId}'+in+parents+and+mimeType+contains+'image'&key=${apiKey}&fields=files(id,name,mimeType)&pageSize=50`;

  https.get(apiUrl, (apiRes) => {
    let body = '';
    apiRes.on('data', chunk => body += chunk);
    apiRes.on('end', () => {
      try {
        const data = JSON.parse(body);
        if (data.error) {
          return res.json({ error: data.error.message || 'Failed to fetch folder contents.' });
        }
        const images = (data.files || []).map(file => ({
          id: file.id,
          name: file.name,
          url: 'https://lh3.googleusercontent.com/d/' + file.id + '=w2000'
        }));
        res.json({ images });
      } catch (e) {
        res.json({ error: 'Failed to parse folder contents.' });
      }
    });
  }).on('error', (err) => {
    console.error('Drive folder error:', err);
    res.json({ error: 'Failed to fetch folder contents.' });
  });
});

module.exports = router;
