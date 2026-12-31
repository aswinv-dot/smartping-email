import { NextResponse } from 'next/server';
import { readSession, resignSession } from './lib/crmSession.js';
import { pageTab, levelFor, isAdmin, ADMIN_PAGES, apiRule, decide, compactAccess } from './lib/access.js';
import { fetchUserRow } from './lib/crmUsers.js';

// Gates the internal CRM dashboard behind the login page (/) and, once signed in, checks what
// each person may open:
//   - Pages: every page belongs to one tab (lib/access.js). No access -> /noaccess.html.
//   - /api routes: guarded by the same tab and level (view = read, edit = change). Routes the Railway worker
//     and the public pages need (webhooks, unsubscribe, registration forms, the cron run endpoints without a
//     cookie) stay open exactly as before.
// The session cookie carries the person's role and access. About every 5 minutes it is re-checked against
// the crm_users table, so a change made on the Users & Access page (or switching someone off) takes effect
// without logging out.
//
// Two cookie formats are accepted:
//   - New: a signed token "v1.<payload>.<signature>" (needs SESSION_SECRET).
//   - Old: base64 of "CRM_USERNAME:CRM_PASSWORD" - the shared login, treated as admin.
//
// If neither CRM_USERNAME/CRM_PASSWORD nor SESSION_SECRET is set, the gate is skipped (fails open) so a
// missing env var can't lock everyone out of the dashboard by accident.

const PUBLIC_PATHS = new Set([
  '/',
  '/ausbildung-alumni.html',
  '/ghc-alum.html',
  '/linktree.html',
  '/linkinbio.html',
  '/favicon.ico',
]);

const RECHECK_MS = 5 * 60 * 1000;
const COOKIE = 'crm_auth';

function cookieHeader(token, expMs) {
  const maxAge = Math.max(60, Math.floor((expMs - Date.now()) / 1000));
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`;
}
const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`;

// Returns { session, setCookie } - session null means "not signed in" (or switched off).
async function resolveSession(req) {
  const user = process.env.CRM_USERNAME, pass = process.env.CRM_PASSWORD, secret = process.env.SESSION_SECRET;
  const raw = req.cookies.get(COOKIE);
  const value = raw && raw.value;
  if (!value) return { session: null, hasCookie: false };
  if (!value.startsWith('v1.')) {
    if (user && pass && value === btoa(`${user}:${pass}`)) return { session: { u: user, r: 'admin', sh: 1 }, hasCookie: true };
    return { session: null, hasCookie: true };
  }
  const data = secret ? await readSession(value, secret) : null;
  if (!data) return { session: null, hasCookie: true };
  if (data.sh) return { session: { ...data, r: 'admin' }, hasCookie: true };
  if (data.t && Date.now() - data.t < RECHECK_MS) return { session: data, hasCookie: true };
  // Stale (or an old cookie with no role): ask the database.
  try {
    const row = await fetchUserRow(data.u, 3500);
    if (!row || !row.active) return { session: null, hasCookie: true, gone: true };
    const extra = { r: row.role, a: row.role === 'admin' ? {} : compactAccess(row.access), t: Date.now() };
    const token = await resignSession(data, secret, extra);
    return { session: { ...data, ...extra }, hasCookie: true, setCookie: cookieHeader(token, data.exp) };
  } catch (e) {
    return { session: data, hasCookie: true }; // database unreachable: keep what the cookie says
  }
}

const jsonErr = (status, body, clear) => {
  const res = NextResponse.json(body, { status });
  if (clear) res.headers.append('Set-Cookie', clearCookie());
  return res;
};

export async function middleware(req) {
  const { pathname } = req.nextUrl;
  if (pathname.startsWith('/_next') || PUBLIC_PATHS.has(pathname)) return NextResponse.next();

  const gateOff = (!process.env.CRM_USERNAME || !process.env.CRM_PASSWORD) && !process.env.SESSION_SECRET;

  if (pathname.startsWith('/api/')) {
    const rule = apiRule(pathname);
    if (!rule || rule.mode === 'open' || gateOff) return NextResponse.next();
    const { session, hasCookie, gone, setCookie } = await resolveSession(req);
    const d = decide(rule, req.method, session, hasCookie);
    if (!d.ok) return jsonErr(d.status, { error: d.error, need: d.need || null }, gone);
    const res = NextResponse.next();
    if (setCookie) res.headers.append('Set-Cookie', setCookie);
    return res;
  }

  if (gateOff) return NextResponse.next();
  const { session, setCookie, gone } = await resolveSession(req);
  if (!session) {
    const res = NextResponse.redirect(new URL('/', req.url));
    if (gone) res.headers.append('Set-Cookie', clearCookie());
    return res;
  }
  const tab = pageTab(pathname);
  let denied = false;
  if (tab && levelFor(session, tab) === 'none') denied = true;
  if (ADMIN_PAGES.includes(pathname) && !isAdmin(session)) denied = true;
  const res = denied ? NextResponse.redirect(new URL('/noaccess.html', req.url)) : NextResponse.next();
  if (setCookie) res.headers.append('Set-Cookie', setCookie);
  return res;
}

export const config = {
  matcher: '/((?!_next/static|_next/image).*)',
};
