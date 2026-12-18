import { NextResponse } from 'next/server';
import { verifySession } from './lib/crmSession.js';

// Gates the internal CRM dashboard pages behind a proper login page (/),
// since this project is being moved onto the public pages.terratern.com
// domain. Signing in at / sets a crm_auth cookie (see pages/api/login.js);
// this middleware checks that cookie.
//
// Two cookie formats are accepted:
//   - New: a signed token "v1.<payload>.<signature>" (needs SESSION_SECRET).
//   - Old: base64 of "CRM_USERNAME:CRM_PASSWORD" — still accepted so people
//     who are already signed in are not logged out by this change.
//
// Left OPEN (no login required):
//   - /                 — the login page itself.
//   - /api/*            — server-to-server calls (Railway cron worker,
//                          Infobip/WhatsApp inbound webhooks, the browser
//                          fetches from the public pages below, and the
//                          login endpoint itself) never carry the cookie
//                          the same way a signed-in browser tab does and
//                          would otherwise break.
//   - The public marketing/registration pages and the assets they need —
//     these are meant to be open to anyone with the link.
//   - Next.js internals and static files.
//
// If neither CRM_USERNAME/CRM_PASSWORD nor SESSION_SECRET is set, the gate is
// skipped (fails open) so a missing env var can't lock everyone out of the
// dashboard by accident.

const PUBLIC_PATHS = new Set([
  '/',
  '/ausbildung-alumni.html',
  '/ghc-alum.html',
  '/linktree.html',
  '/linkinbio.html',
  '/favicon.ico',
]);

export async function middleware(req) {
  const { pathname } = req.nextUrl;

  if (
    pathname.startsWith('/api/') ||
    pathname.startsWith('/_next') ||
    PUBLIC_PATHS.has(pathname)
  ) {
    return NextResponse.next();
  }

  const user = process.env.CRM_USERNAME;
  const pass = process.env.CRM_PASSWORD;
  const secret = process.env.SESSION_SECRET;
  if ((!user || !pass) && !secret) return NextResponse.next();

  const cookie = req.cookies.get('crm_auth');
  const value = cookie && cookie.value;
  if (value) {
    if (value.startsWith('v1.')) {
      if (secret && (await verifySession(value, secret))) return NextResponse.next();
    } else if (user && pass && value === btoa(`${user}:${pass}`)) {
      return NextResponse.next();
    }
  }

  const loginUrl = new URL('/', req.url);
  return NextResponse.redirect(loginUrl);
}

export const config = {
  matcher: '/((?!_next/static|_next/image).*)',
};
