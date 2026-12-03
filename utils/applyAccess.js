'use strict';

// Apply Now is only for applicants Hive has already vetted. They get one
// shared sign-in (username + password) from the team; anyone else can send a
// Request Access form instead.
//
// The sign-in lives only in the server's environment, never in the code:
//   APPLY_NOW_USERNAME  (compared without regard to case)
//   APPLY_NOW_PASSWORD  (exact)
// If either is missing, nobody can sign in: the gate stays closed rather than
// letting everyone through.

const crypto = require('crypto');

function configuredLogin() {
  const username = String(process.env.APPLY_NOW_USERNAME || '').trim();
  const password = String(process.env.APPLY_NOW_PASSWORD || '');
  return username && password ? { username, password } : null;
}

// Compares fixed-length digests so the check takes the same time either way.
function sameText(a, b) {
  const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

// Returns { ok, configured }.
function checkApplyLogin(username, password) {
  const login = configuredLogin();
  if (!login) return { ok: false, configured: false };
  const userOk = sameText(String(username || '').trim().toLowerCase(), login.username.toLowerCase());
  const passOk = sameText(String(password || ''), login.password);
  return { ok: userOk && passOk, configured: true };
}

// Signed-in applicants, and admins (so the team can check the form).
function hasApplyAccess(req) {
  return !!(req.session && (req.session.applyNowAccess || req.session.adminId));
}

module.exports = { checkApplyLogin, hasApplyAccess };
