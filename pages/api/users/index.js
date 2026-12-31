import { readSession } from '../../../lib/crmSession.js';
import { TAB_KEYS, cleanAccess } from '../../../lib/access.js';
import { CRM_SUPABASE_URL, fetchUserRow } from '../../../lib/crmUsers.js';

if (!globalThis.crypto) globalThis.crypto = require('crypto').webcrypto;

// Admin only (middleware.js blocks everyone else; this checks again against the database).
//  GET                       -> all users (never the password hash)
//  POST { username, name?, password?, role?, active?, access? }
//        creates the user (password required) or updates it (password optional = reset).
//  Passwords are hashed inside Supabase by crm_admin_upsert_user (see crm_access.sql) and never logged.
//  An admin cannot demote or switch off their own account, so nobody can lock the CRM out by accident.
const key = () => process.env.SUPABASE_SERVICE_ROLE_KEY;
const hdr = () => ({ apikey: key(), Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json' });
const EMAIL = /^[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

async function callerName(req) {
  const m = (req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith('crm_auth='));
  const v = m ? decodeURIComponent(m.slice('crm_auth='.length)) : '';
  if (v.startsWith('v1.')) { const s = await readSession(v, process.env.SESSION_SECRET); return s ? { name: s.u, shared: !!s.sh } : null; }
  if (v) return { name: process.env.CRM_USERNAME || 'admin', shared: true };
  return null;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (!key()) return res.status(500).json({ error: 'SUPABASE_SERVICE_ROLE_KEY is not set on the server.' });
    const me = await callerName(req);
    if (!me) return res.status(401).json({ error: 'Not signed in' });
    if (!me.shared) {
      const row = await fetchUserRow(me.name, 5000);
      if (!row || !row.active || row.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
    }

    if (req.method === 'GET') {
      const r = await fetch(`${CRM_SUPABASE_URL}/rest/v1/crm_users?select=username,name,role,active,access,created_at,last_login_at&order=created_at.asc`, { headers: hdr() });
      if (!r.ok) {
        const t = await r.text();
        if (/column .* does not exist|role|access/i.test(t)) return res.status(400).json({ error: 'Run crm_access.sql in the CRM login Supabase project first.' });
        throw new Error(`Supabase ${r.status}`);
      }
      const rows = await r.json();
      return res.status(200).json({
        tabs: TAB_KEYS, me: me.name,
        users: rows.map((x) => ({ username: x.username, name: x.name || '', role: x.role === 'admin' ? 'admin' : 'user', active: x.active !== false, access: cleanAccess(x.access), created_at: x.created_at, last_login_at: x.last_login_at })),
      });
    }

    if (req.method === 'POST') {
      const b = req.body || {};
      const username = String(b.username || '').trim().toLowerCase();
      if (!EMAIL.test(username)) return res.status(400).json({ error: 'Username must be an email address' });
      const password = b.password == null || b.password === '' ? null : String(b.password);
      if (password !== null && (password.length < 8 || password.length > 100)) return res.status(400).json({ error: 'Password must be 8 to 100 characters' });
      const role = b.role === 'admin' ? 'admin' : 'user';
      const active = b.active !== false;
      const name = String(b.name || '').trim().slice(0, 80);
      if (username === String(me.name).toLowerCase() && (role !== 'admin' || !active)) return res.status(400).json({ error: 'You cannot remove your own admin access or switch yourself off.' });

      const existing = await fetchUserRow(username, 5000);
      if (!existing && password === null) return res.status(400).json({ error: 'A password is needed for a new user' });
      const r = await fetch(`${CRM_SUPABASE_URL}/rest/v1/rpc/crm_admin_upsert_user`, {
        method: 'POST', headers: hdr(),
        body: JSON.stringify({ p_username: username, p_name: name || (existing ? existing.name : ''), p_password: password, p_role: role, p_access: cleanAccess(b.access), p_active: active }),
      });
      if (!r.ok) {
        const t = await r.text();
        if (/crm_admin_upsert_user/i.test(t)) return res.status(400).json({ error: 'Run crm_access.sql in the CRM login Supabase project first.' });
        throw new Error(`Supabase ${r.status}`);
      }
      return res.status(200).json({ success: true, created: !existing });
    }
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
