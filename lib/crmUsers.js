// Reads / writes the CRM login table (crm_users) in the CRM login Supabase project, with the server-only service key.
import { cleanAccess } from './access.js';

export const CRM_SUPABASE_URL = 'https://otzmitwvvetdzheogtkr.supabase.co';

function hdr(key) { return { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }; }

// One user row (role, access, active, name) or null if there is none. Throws if Supabase cannot be reached.
export async function fetchUserRow(username, timeoutMs) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error('no service key');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 4000);
  try {
    const u = encodeURIComponent(String(username || '').trim().toLowerCase());
    const r = await fetch(`${CRM_SUPABASE_URL}/rest/v1/crm_users?username=eq.${u}&select=username,name,role,active,access&limit=1`, { headers: hdr(key), signal: ctrl.signal });
    if (!r.ok) throw new Error(`Supabase ${r.status}`);
    const rows = await r.json();
    if (!Array.isArray(rows) || !rows.length) return null;
    const x = rows[0];
    return { username: x.username, name: x.name || '', role: x.role === 'admin' ? 'admin' : 'user', active: x.active !== false, access: cleanAccess(x.access) };
  } finally { clearTimeout(timer); }
}
