import { readSession } from '../../lib/crmSession.js';
import { TABS, levelFor, isAdmin } from '../../lib/access.js';

if (!globalThis.crypto) globalThis.crypto = require('crypto').webcrypto;

// GET -> who is signed in and what they may open. Used by the menu and by every page's view-only handling.
// (middleware.js has already refreshed the cookie from the database if it was older than 5 minutes.)
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });
  res.setHeader('Cache-Control', 'no-store');
  const secret = process.env.SESSION_SECRET;
  const m = (req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith('crm_auth='));
  const value = m ? decodeURIComponent(m.slice('crm_auth='.length)) : '';
  let s = null;
  if (value.startsWith('v1.')) s = await readSession(value, secret);
  else if (value) s = { u: process.env.CRM_USERNAME || 'admin', r: 'admin', sh: 1 };
  else if ((!process.env.CRM_USERNAME || !process.env.CRM_PASSWORD) && !secret) s = { u: 'admin', r: 'admin', sh: 1 }; // gate is off
  if (!s) return res.status(401).json({ error: 'Not signed in' });
  if (s.sh) s = { ...s, r: 'admin' };
  const access = {};
  for (const t of TABS) { const l = levelFor(s, t.key); if (l !== 'none') access[t.key] = l; }
  return res.status(200).json({ user: s.u, role: isAdmin(s) ? 'admin' : 'user', shared: !!s.sh, access });
}
