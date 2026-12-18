// Read-only, login-protected proxy to the MAIN Supabase project.
// Browser pages call /api/sb/rest/v1/<table>?<same query as before>
// The secret key stays on the server (process.env.SUPABASE_KEY).
import { verifySession } from '../../../lib/crmSession';

const SUPABASE_URL = 'https://oagsgovnxgiszofgytre.supabase.co';
const BLOCKED_TABLES = new Set(['crm_users']);

function getCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

async function isAuthed(req) {
  const c = getCookie(req, 'crm_auth');
  if (!c) return false;
  if (c.startsWith('v1.')) {
    const secret = process.env.SESSION_SECRET;
    if (!secret) return false;
    return !!(await verifySession(c, secret));
  }
  const u = process.env.CRM_USERNAME, p = process.env.CRM_PASSWORD;
  if (!u || !p) return false;
  return c === Buffer.from(u + ':' + p).toString('base64');
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).json({ error: 'Read-only endpoint' });
  }
  if (!(await isAuthed(req))) return res.status(401).json({ error: 'Login required' });

  const key = process.env.SUPABASE_KEY;
  if (!key) return res.status(500).json({ error: 'SUPABASE_KEY not configured' });

  const parts = req.query.path || [];
  if (parts.length !== 3 || parts[0] !== 'rest' || parts[1] !== 'v1') {
    return res.status(400).json({ error: 'Only /rest/v1/<table> is allowed' });
  }
  const table = parts[2];
  if (!/^[a-z0-9_]+$/.test(table) || BLOCKED_TABLES.has(table)) {
    return res.status(403).json({ error: 'Table not allowed' });
  }

  const qIndex = req.url.indexOf('?');
  const qs = qIndex > -1 ? req.url.slice(qIndex) : '';

  const headers = { apikey: key, Authorization: 'Bearer ' + key };
  if (req.headers.range && /^\d+-\d*$/.test(req.headers.range)) headers['Range'] = req.headers.range;
  if (req.headers['range-unit']) headers['Range-Unit'] = req.headers['range-unit'];
  if (req.headers.prefer && /^count=(exact|planned|estimated)$/.test(req.headers.prefer)) headers['Prefer'] = req.headers.prefer;

  try {
    const r = await fetch(SUPABASE_URL + '/rest/v1/' + table + qs, { method: req.method, headers });
    const body = await r.text();
    const ct = r.headers.get('content-type'); if (ct) res.setHeader('Content-Type', ct);
    const cr = r.headers.get('content-range'); if (cr) res.setHeader('Content-Range', cr);
    return res.status(r.status).send(body);
  } catch (e) {
    return res.status(502).json({ error: 'Upstream error' });
  }
}
