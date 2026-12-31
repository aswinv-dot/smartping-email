// Validates the login form and, on success, sets the session cookie that
// middleware.js checks on every dashboard page request.
//
// Who can sign in:
//   1. People in the Supabase table crm_users (password checked inside Supabase
//      by the crm_check_login function; passwords are stored hashed).
//   2. The shared CRM_USERNAME / CRM_PASSWORD from the Vercel environment
//      variables, kept as a fallback so nobody can be locked out.
// With SESSION_SECRET set, the cookie is a signed token holding only the
// username and an expiry (no password). Without it, the shared login keeps the
// old cookie format and Supabase users cannot sign in (a clear error is shown).

import { signSession } from '../../lib/crmSession.js';
import { fetchUserRow } from '../../lib/crmUsers.js';
import { compactAccess } from '../../lib/access.js';

if (!globalThis.crypto) {
  // eslint-disable-next-line global-require
  globalThis.crypto = require('crypto').webcrypto;
}

const SUPABASE_URL = 'https://otzmitwvvetdzheogtkr.supabase.co';

// Small in-memory brake against password guessing — resets on cold start /
// per instance, so it's a speed bump, not a hard guarantee.
const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 8;
const attempts = new Map(); // ip -> [timestamps]

function isRateLimited(ip) {
  const now = Date.now();
  const arr = (attempts.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  arr.push(now);
  attempts.set(ip, arr);
  if (attempts.size > 5000) attempts.clear();
  return arr.length > MAX_PER_WINDOW;
}

// Returns the user's username if the Supabase check passes, null if the
// username/password is wrong. Throws if Supabase could not be reached.
async function checkSupabaseUser(username, password) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) return null;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/crm_check_login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: key, Authorization: `Bearer ${key}` },
    body: JSON.stringify({ p_username: username, p_password: password }),
  });
  if (!r.ok) throw new Error(`Supabase ${r.status}`);
  const rows = await r.json();
  return Array.isArray(rows) && rows.length ? rows[0].o_username : null;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  const ip =
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket?.remoteAddress ||
    'unknown';
  if (isRateLimited(ip)) {
    return res.status(429).json({ ok: false, error: 'Too many attempts. Please wait a minute and try again.' });
  }

  const body = req.body || {};
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const expectedUser = process.env.CRM_USERNAME;
  const expectedPass = process.env.CRM_PASSWORD;
  const secret = process.env.SESSION_SECRET;
  const haveShared = !!(expectedUser && expectedPass);

  if (!haveShared && !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(500).json({
      ok: false,
      error: 'No login is configured on the server (CRM_USERNAME / CRM_PASSWORD or Supabase users)',
    });
  }

  let who = null;
  let viaShared = false;
  if (haveShared && username === expectedUser && password === expectedPass) {
    who = expectedUser;
    viaShared = true;
  } else if (username && password) {
    try {
      who = await checkSupabaseUser(username, password);
    } catch (e) {
      return res.status(503).json({ ok: false, error: 'Login service is unavailable right now. Please try again.' });
    }
  }
  if (!who) {
    return res.status(401).json({ ok: false, error: 'Incorrect username or password' });
  }

  const maxAge = 60 * 60 * 24 * 30; // 30 days
  let token;
  if (secret) {
    // The shared login is an admin. A person from crm_users carries their role and tab access in the cookie.
    let extra = { r: 'admin', sh: 1, t: Date.now() };
    if (!viaShared) {
      let row = null;
      try { row = await fetchUserRow(who, 5000); } catch (e) { return res.status(503).json({ ok: false, error: 'Login service is unavailable right now. Please try again.' }); }
      if (!row || !row.active) return res.status(401).json({ ok: false, error: 'Incorrect username or password' });
      extra = { r: row.role, a: row.role === 'admin' ? {} : compactAccess(row.access), t: Date.now() };
    }
    token = await signSession(who, secret, maxAge, extra);
  } else if (viaShared) {
    token = Buffer.from(`${expectedUser}:${expectedPass}`).toString('base64'); // old format
  } else {
    return res.status(500).json({ ok: false, error: 'SESSION_SECRET is not configured on the server' });
  }

  res.setHeader(
    'Set-Cookie',
    `crm_auth=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${
      process.env.NODE_ENV === 'production' ? '; Secure' : ''
    }`
  );
  return res.status(200).json({ ok: true });
}
