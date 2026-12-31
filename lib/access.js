// Who may open which tab, and at which level. Plain JS with no Node-only imports,
// so the same file runs in middleware.js (Edge) and in the /api routes.
//
// Levels per tab:  none (hidden + blocked)  |  view (read only)  |  edit (everything)
// A user's access is a map { 'email.dashboard': 'edit', 'wa.journey': 'view', ... }; a missing tab = none.
// Admins have edit on every tab and manage users.

export const TABS = [
  { key: 'email.dashboard',  group: 'Email x SmartPing',        label: 'Dashboard',           pages: ['/home.html'] },
  { key: 'email.automation', group: 'Email x SmartPing',        label: 'Automation',          pages: ['/email-automation.html'] },
  { key: 'email.campaigns',  group: 'Email x SmartPing',        label: 'Campaigns',           pages: ['/compose.html', '/email.html', '/email-inbox.html'] },
  { key: 'email.analytics',  group: 'Email x SmartPing',        label: 'Analytics',           pages: ['/analytics.html'] },
  { key: 'email.journey',    group: 'Email x SmartPing',        label: 'Conversions Journey', pages: ['/conversions-journey.html'] },
  { key: 'email.contacts',   group: 'Email x SmartPing',        label: 'Contacts',            pages: ['/contacts.html'] },
  { key: 'wa.dashboard',     group: 'WhatsApp x SmartPing',     label: 'Dashboard',           pages: ['/wa-overview.html'] },
  { key: 'wa.automation',    group: 'WhatsApp x SmartPing',     label: 'Automation',          pages: ['/wa-drip.html'] },
  { key: 'wa.campaigns',     group: 'WhatsApp x SmartPing',     label: 'Campaigns',           pages: ['/wa-campaigns.html'] },
  { key: 'wa.journey',       group: 'WhatsApp x SmartPing',     label: 'Conversions Journey', pages: ['/wa-journey.html'] },
  { key: 'wa.contacts',      group: 'WhatsApp x SmartPing',     label: 'Contacts',            pages: ['/wa-contacts.html'] },
  { key: 'wa.manual',        group: 'WhatsApp x SmartPing',     label: 'Manual Send',         pages: ['/wa-manual.html'] },
  { key: 'aicalls.tracker',  group: 'AI Calls',                 label: 'AI Call Tracker',     pages: ['/ai-calls.html'] },
  { key: 'capi.dashboard',   group: 'Meta Ads x CAPI',          label: 'Dashboard',           pages: ['/capi-dashboard.html'] },
  { key: 'linktree.cms',     group: 'Social Media x Linktree',  label: 'CMS',                 pages: ['/linktree-admin.html'] },
  { key: 'alumni.cms',       group: 'Ops x Alumni Webinar',     label: 'CMS',                 pages: ['/alumni-webinar-admin.html'] },
];
export const TAB_KEYS = TABS.map(t => t.key);
export const ADMIN_PAGES = ['/users.html'];
export const ADMIN_APIS = ['/api/users'];

const PAGE_TAB = {};
for (const t of TABS) for (const p of t.pages) PAGE_TAB[p] = t.key;
export const pageTab = (pathname) => PAGE_TAB[pathname] || null;

const RANK = { none: 0, view: 1, edit: 2 };
const SHORT = { v: 'view', e: 'edit', view: 'view', edit: 'edit' };
export const levelName = (v) => SHORT[v] || 'none';

// Cookie form is compact ({key: 'v'|'e'}); the database form is {key: 'view'|'edit'}. Both read the same.
export function cleanAccess(map) {
  const out = {};
  if (!map || typeof map !== 'object') return out;
  for (const k of TAB_KEYS) { const l = SHORT[map[k]]; if (l) out[k] = l; }
  return out;
}
export const compactAccess = (map) => { const o = {}; const c = cleanAccess(map); for (const k in c) o[k] = c[k] === 'edit' ? 'e' : 'v'; return o; };

// session = { r: 'admin' | 'user', a: {...} }. An old cookie with no role counts as a full-access user
// until the first refresh from the database (done by middleware.js).
export function levelFor(session, tabKey) {
  if (!session || !tabKey) return 'none';
  if (session.r === 'admin') return 'edit';
  if (!session.r && !session.a) return 'edit';
  return levelName((session.a || {})[tabKey]);
}
export const isAdmin = (session) => !!session && session.r === 'admin';
export const allows = (level, need) => RANK[level] >= RANK[need];
export const bestLevel = (session, tabs) => tabs.reduce((best, k) => (RANK[levelFor(session, k)] > RANK[best] ? levelFor(session, k) : best), 'none');

const EMAIL = ['email.dashboard', 'email.automation', 'email.campaigns', 'email.analytics', 'email.journey', 'email.contacts'];
const ALL = TAB_KEYS;

// How each /api route is guarded.  mode:
//   open       no login needed (public pages, webhooks, the login itself)
//   any        any signed-in user
//   tabs       needs view (GET/HEAD) or edit (anything else) on at least one of `tabs`
//   cron       same as tabs, but a call with NO cookie is let through (the Railway worker has none)
// readOnly: true  -> every method only needs view (the route reads data, even when called with POST)
// publicGet: true -> GET stays open (public pages read it), writes need the tab
// Routes not listed here behave as before (open), so nothing the worker relies on can break.
const R = (path, mode, tabs, extra) => ({ path, mode, tabs: tabs || [], ...(extra || {}) });
export const API_RULES = [
  R('/api/login', 'open'), R('/api/logout', 'open'),
  R('/api/email/webhook-infobip', 'open'), R('/api/email/webhook-infobip-inbound', 'open'), R('/api/email/unsubscribe', 'open'),
  R('/api/webinar/submit-lead', 'open'),
  R('/api/me', 'any'),
  R('/api/email/automation/status', 'any'), R('/api/email/automation/product-status', 'any'), R('/api/email/automation/product-emails', 'any'),

  R('/api/email/health', 'tabs', EMAIL, { readOnly: true }),
  R('/api/email/automation/product-home', 'tabs', EMAIL),
  R('/api/email/automation/overview', 'tabs', ['email.dashboard']),
  R('/api/email/automation/journey', 'tabs', ['email.journey']),
  R('/api/email/automation/analytics', 'tabs', ['email.automation', 'email.analytics']),
  R('/api/email/automation/bad', 'tabs', ['email.automation']),
  R('/api/email/automation/conversion', 'tabs', ['email.automation']),
  R('/api/email/automation/daily', 'tabs', ['email.automation']),
  R('/api/email/automation/pool', 'tabs', ['email.automation']),
  R('/api/email/automation/sequence', 'tabs', ['email.automation']),
  R('/api/email/automation/control', 'tabs', ['email.automation']),
  R('/api/email/automation/step-template', 'tabs', ['email.automation', 'email.campaigns']),
  R('/api/email/automation/run', 'cron', ['email.automation']),
  R('/api/email/send', 'cron', ['email.campaigns']),
  R('/api/email/campaign-queue', 'tabs', ['email.campaigns']),
  R('/api/email/campaign-control', 'tabs', ['email.campaigns', 'email.analytics']),
  R('/api/email/campaign-status', 'tabs', ['email.campaigns', 'email.analytics']),
  R('/api/email/drafts', 'tabs', ['email.campaigns', 'email.analytics', 'email.automation']),
  R('/api/email/replies', 'tabs', ['email.campaigns']),
  R('/api/email/contacts', 'tabs', ['email.contacts']),
  R('/api/email/metabase-fetch', 'tabs', ['email.contacts'], { readOnly: true }),

  R('/api/whatsapp/drip/overview', 'tabs', ['wa.dashboard']),
  R('/api/whatsapp/drip/journey', 'tabs', ['wa.journey']),
  R('/api/whatsapp/drip/contacts', 'tabs', ['wa.contacts']),
  R('/api/whatsapp/drip/status', 'tabs', ['wa.automation']),
  R('/api/whatsapp/drip/steps', 'tabs', ['wa.automation']),
  R('/api/whatsapp/drip/pool', 'tabs', ['wa.automation']),
  R('/api/whatsapp/drip/control', 'tabs', ['wa.automation']),
  R('/api/whatsapp/drip/run', 'cron', ['wa.automation']),
  R('/api/whatsapp/campaigns', 'tabs', ['wa.campaigns', 'wa.manual']),
  R('/api/whatsapp/metabase-proxy', 'tabs', ['wa.campaigns', 'wa.manual'], { readOnly: true }),
  R('/api/whatsapp/smartping', 'tabs', ['wa.campaigns', 'wa.manual']),
  R('/api/whatsapp/test', 'tabs', ['wa.manual']),

  R('/api/aicalls/summary', 'tabs', ['aicalls.tracker']),
  R('/api/sb', 'tabs', ['email.analytics', 'wa.manual'], { prefix: true }),
  R('/api/sbc', 'tabs', ['capi.dashboard'], { prefix: true }),
  R('/api/linktree/config', 'tabs', ['linktree.cms'], { publicGet: true }),
  R('/api/webinar/config', 'tabs', ['alumni.cms']),
  R('/api/users', 'admin', [], { prefix: true }),
];

export function apiRule(pathname) {
  for (const r of API_RULES) {
    if (pathname === r.path) return r;
    if ((r.prefix || r.path === '/api/whatsapp/campaigns') && pathname.startsWith(r.path + '/')) return r;
  }
  return null; // unlisted route: behaves as before
}

// Decide one request. Returns { ok: true } or { ok: false, status, error, need? }.
export function decide(rule, method, session, hasCookie) {
  const m = String(method || 'GET').toUpperCase();
  if (!rule || rule.mode === 'open') return { ok: true };
  if (rule.mode === 'cron' && !hasCookie) return { ok: true };
  if (rule.mode === 'admin') {
    if (!session) return { ok: false, status: 401, error: 'Not signed in' };
    return isAdmin(session) ? { ok: true } : { ok: false, status: 403, error: 'Admins only' };
  }
  if (rule.publicGet && (m === 'GET' || m === 'HEAD' || m === 'OPTIONS')) return { ok: true };
  if (!session) return { ok: false, status: 401, error: 'Not signed in' };
  if (rule.mode === 'any') return { ok: true };
  const need = (m === 'GET' || m === 'HEAD' || m === 'OPTIONS' || rule.readOnly) ? 'view' : 'edit';
  const have = bestLevel(session, rule.tabs);
  if (allows(have, need)) return { ok: true };
  return { ok: false, status: 403, error: need === 'edit' && have === 'view' ? 'View only: you can look but not change this.' : 'You do not have access to this.', need };
}
