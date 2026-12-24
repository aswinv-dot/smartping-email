import { createClient } from '@supabase/supabase-js';
import { sendInfobipEmail } from '../../../../lib/infobip';
import { promises as dns } from 'dns';
import { loadVersionCtx, resolveDraft } from '../../../../lib/stepVersions';
import { PROGRAMS, DEFAULT_PRODUCT, stateIdFor, hasProductCols, scoped, productParam } from '../../../../lib/productFilter';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  process.env.SUPABASE_KEY
);

// Same public Metabase card contacts.js/contacts.html already sync from —
// per request, the pool is auto-populated from this directly rather than
// hand-picked. Filtered here to rows where webinar_attended = 'Yes'.
const METABASE_EMAIL_URL = 'https://metabase.terratern.com/api/public/card/d14792bd-69e5-4d64-b693-1f70153724d0/query/json';

// Same payments card the conversion report reads: one row per lead with a
// first payment (status 3, amount > 0, installment 1).
const METABASE_PAYMENTS_URL = 'https://metabase.terratern.com/api/public/card/b139af14-a821-472d-8e20-32397def7818/query/json';

const FOOTER_ADDRESS = 'TerraTern · Ground Floor, HustleHub 1703, 17th Cross Road, HSR Layout Sector 4, Bangalore, Karnataka 560102';
const MAPS_URL = 'https://maps.app.goo.gl/2t5EJgFcnitifG1c8';

// ---------------------------------------------------------------------------
// Email validator (layer 1: free checks, no outside service).
// Used when a lead is added to the pool, and again (format rules only, no
// network) when deciding who is due. A bad address is never emailed.
//  1. Format      - must look like a real address.
//  2. Blocklist   - test / internal / throwaway domains (subdomains too).
//  3. Gmail rules - Gmail usernames are letters, digits and dots only, and
//                   far longer than 3 characters (so "ss@gmail.com" can't exist).
//  4. Domain DNS  - the domain must be able to receive mail (MX, else A).
//                   A DNS timeout or error never blocks anyone.
// Add more blocked domains to the list below.
// ---------------------------------------------------------------------------
const BLOCKED_DOMAINS = [
  'example.com', 'example.org', 'example.net', 'terratern.com',
  'mailinator.com', 'guerrillamail.com', '10minutemail.com', 'tempmail.com',
  'yopmail.com', 'sharklasers.com', 'trashmail.com',
];
const EMAIL_RE = /^[a-z0-9._%+'-]+@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const bad = (reason) => ({ ok: false, reason });

function validateEmailStatic(raw) {
  const email = String(raw || '').trim().toLowerCase();
  if (!email) return bad('empty address');
  if (email.length > 254 || !EMAIL_RE.test(email)) return bad('bad format');
  const at = email.lastIndexOf('@');
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return bad('bad format');
  if (!/^[a-z]{2,}$/.test(domain.split('.').pop())) return bad('bad domain ending');
  if (BLOCKED_DOMAINS.some(d => domain === d || domain.endsWith('.' + d))) return bad(`blocked domain (${domain})`);
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    const base = local.split('+')[0];
    if (!/^[a-z0-9.]+$/.test(base)) return bad('invalid Gmail username');
    const n = base.replace(/\./g, '').length;
    if (n < 4 || n > 30) return bad('invalid Gmail username length');
  }
  return { ok: true };
}

function withTimeout(promise, ms) {
  let t;
  const timer = new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error('dns timeout'), { code: 'ETIMEOUT' })), ms); });
  return Promise.race([promise, timer]).finally(() => clearTimeout(t));
}
const NO_SUCH_DOMAIN = (e) => e && (e.code === 'ENOTFOUND' || e.code === 'ENODATA');

// true = the domain can receive mail (or we could not tell); false = it cannot.
async function domainCanReceiveMail(domain, cache) {
  if (cache.has(domain)) return cache.get(domain);
  let ok = true;
  try {
    const mx = await withTimeout(dns.resolveMx(domain), 4000);
    if (!mx || !mx.length) throw Object.assign(new Error('no mx'), { code: 'ENODATA' });
  } catch (e) {
    if (NO_SUCH_DOMAIN(e)) {
      try {
        const a = await withTimeout(dns.resolve4(domain), 4000);
        ok = !!(a && a.length);
      } catch (e2) { ok = !NO_SUCH_DOMAIN(e2); }
    } // timeouts and other DNS errors: do not block
  }
  cache.set(domain, ok);
  return ok;
}

async function validateEmail(raw, cache) {
  const st = validateEmailStatic(raw);
  if (!st.ok) return st;
  const domain = String(raw).trim().toLowerCase().split('@').pop();
  if (!(await domainCanReceiveMail(domain, cache))) return bad(`domain cannot receive mail (${domain})`);
  return { ok: true };
}

// Plain-text twin of the HTML body, so the email goes out as multipart.
function htmlToText(html) {
  return String(html || '')
    .replace(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, href, label) => {
      const t = label.replace(/<[^>]+>/g, '').trim();
      return t && t !== href ? `${t} (${href})` : href;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, '\n')
    .replace(/<hr\s*\/?>/gi, '\n----\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// {{signature}}: a real BDE signs with their own name; no real BDE (empty, dummy, virtual, counsellor) -> the founder sign-off.
const FOUNDER_SIGNATURE = 'Divyansh Chaudhari<br>Founder - TerraTern | 3x Entrepreneur';
function signatureFor(bdeName) {
  const n = cleanBde(bdeName);
  if (!n) return FOUNDER_SIGNATURE;
  const safe = n.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `${safe}<br>Certified Immigration Expert,<br>TerraTern Pvt Ltd, Bangalore`;
}
function resolveTokens(html, contact) {
  return String(html || '')
    .replace(/\{\{signature\}\}/g, () => signatureFor(contact.bde_name))
    .replace(/\{\{name\}\}/g, (contact.fullname || '').trim() || 'there')
    .replace(/\{\{email\}\}/g, contact.email || '')
    .replace(/\{\{mobile\}\}/g, contact.mobile || '');
}

// Supabase returns at most 1000 rows per request, so large tables must be
// read in pages or rows past the 1000th are silently never seen.
async function fetchAllRows(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().order('id', { ascending: true }).range(from, from + 999);
    if (error) return { data: null, error };
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return { data: out, error: null };
}

// Hard ceiling per invocation, so a large pool can't try to push
// thousands of sends through one synchronous serverless call and hit its
// timeout. Purely a request-shape safety net. If more than this many are
// due, the rest stay due and are picked up on the next tick (next day,
// or a manual Run Now).
const MAX_PER_TICK = 300;

// Step delays are counted in IST calendar days, not exact 24h gaps. Sends in
// one tick are stamped seconds-to-minutes apart, so an exact "last_sent_at +
// 24h" check made most contacts miss the next day's tick and slip a full day
// (every step took 2 days). Comparing IST dates keeps "1 day" = next day's tick.
const IST_OFFSET_MS = 330 * 60000;
// How many IST days of webinar attendees enter the pool on each sync,
// counting TODAY as day 1. 2 = today + yesterday: attendees are added and
// emailed at the 5:30 PM / 9:30 PM checks the same day, and anyone a check
// missed (late attendance data, a down cron) is picked up the next day.
// Nobody is emailed twice: the pool is deduped by email (any status).
const ENTRY_DAYS = 2;
const istDayNumber = (ms) => Math.floor((ms + IST_OFFSET_MS) / 86400000);

// Metabase can return a date as "2026-11-22", "2026-11-22T00:00:00+05:30" or
// "November 22, 2026". Reduce any of them to a YYYY-MM-DD key.
function istDateKey(v) {
  if (!v) return '';
  const str = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  const d = new Date(str);
  if (isNaN(d)) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Reads the Metabase card: everyone who attended an Opportunity Card webinar
// in the last 60 days, with their CURRENT lead_status / lead_stage and the
// date they last attended (last_attended_date, IST).
//
// Two jobs, both safe to repeat every day:
//  1. ENTRY — only leads whose last_attended_date is YESTERDAY (IST) and who
//     are not already in the pool are added. Their status and stage at that
//     moment are saved once as initial_status / initial_stage (and as the
//     first current_status / current_stage). Existing pool rows — whatever
//     their status — are never re-added or reset (on_conflict do nothing).
//  2. REFRESH — for every lead already in the pool who appears in the card,
//     current_status / current_stage are updated to what the card says now.
// SENDER NAME: each email goes out under the lead's BDE name (from the card's `bde` column).
// No BDE name, or a name containing dummy / bde / virtual / counsel(l)or -> the fallback name. Needs the pool column bde_name
// (bde_names.sql); until it exists, the draft's own sender name is used, as before.
const FALLBACK_SENDER = 'TerraTern Immigration';
function cleanBde(v) {
  const t = String(v == null ? '' : v).replace(/[<>"\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!t || /^(null|none|n\/a|-|—)$/i.test(t) || /dummy|bde|virtual|counsel/i.test(t)) return null;
  return t;
}
async function hasBdeCol() {
  try { const { error } = await sb.from('email_automation_pool').select('bde_name').limit(1); return !error; }
  catch (e) { return false; }
}

// PRODUCTS: every lead on the card carries a `product` (Opportunity Card, Nurses & Physiotherapists,
// Canada PR, Australia PR). A lead with a missing/unknown product is never added (strict). An old card
// with no `product` column at all is read as Opportunity Card, as before.
// RULE: a lead joins the pool only while THEIR product's engine is running (isOn). Leads of a product
// whose engine is off are not added, so nobody gets a stale Step 1 weeks later when it is switched on.
async function syncPoolFromMetabase(dryRun = false, pc = false, isOn = () => true) {
  const bdeCol = await hasBdeCol();
  const res = await fetch(METABASE_EMAIL_URL, { headers: { 'Accept-Encoding': 'identity' } });
  const rows = await res.json();
  if (!Array.isArray(rows)) throw new Error('Metabase returned an unexpected response');

  const attended = rows.filter(r => String(r.webinar_attended || '').trim().toLowerCase() === 'yes');
  const candidates = attended
    .map(r => ({
      email: String(r.email || '').toLowerCase().trim(),
      fullname: r.fullname || r.name || '',
      mobile: r.mobile || '',
      lead_id: r.lead_id != null ? String(r.lead_id) : null,
      status: r.lead_status || null,
      stage: r.lead_stage || null,
      lastAttended: istDateKey(r.last_attended_date || r.webinar_time_ist),
      bde: cleanBde(r.bde),
      product: Object.prototype.hasOwnProperty.call(r, 'product')
        ? (PROGRAMS.includes(String(r.product || '').trim()) ? String(r.product).trim() : null)
        : DEFAULT_PRODUCT,
    }))
    .filter(c => c.email);

  // Dedup within this batch (Metabase can repeat a lead across rows). The first row wins
  // (the card is sorted by webinar time), so a lead who attended two products stays in the first.
  const byEmail = new Map();
  for (const c of candidates) if (!byEmail.has(c.email)) byEmail.set(c.email, c);
  const unique = [...byEmail.values()].filter(c => c.product); // strict: no product / unknown product = never added

  const entryDates = new Set();
  for (let i = 0; i < ENTRY_DAYS; i++) entryDates.add(new Date(Date.now() + IST_OFFSET_MS - i * 86400000).toISOString().slice(0, 10));
  const inWindow = unique.filter(c => entryDates.has(c.lastAttended));
  const entrants = inWindow.filter(c => isOn(c.product)); // rule: only products whose engine is running
  const skippedOff = {};
  for (const c of inWindow) if (!isOn(c.product)) skippedOff[c.product] = (skippedOff[c.product] || 0) + 1;
  const nowIso = new Date().toISOString();

  let added = 0;
  let wouldAdd = 0, sample = [], blockedCount = 0, blockedSample = [];
  if (entrants.length) {
    const { data: existing } = await fetchAllRows(() => sb.from('email_automation_pool').select('id,email'));
    const existingSet = new Set((existing || []).map(e => e.email.toLowerCase()));
    // Validate every new lead. A bad address is still saved, but already
    // marked 'removed', so it is never emailed and never re-enters later.
    const dnsCache = new Map();
    const checked = [];
    for (const c of entrants.filter(c => !existingSet.has(c.email))) {
      checked.push({ c, v: await validateEmail(c.email, dnsCache) });
    }
    const toInsert = checked.map(({ c, v }) => ({
      email: c.email, fullname: c.fullname, mobile: c.mobile, lead_id: c.lead_id,
      initial_status: c.status, initial_stage: c.stage,
      current_status: c.status, current_stage: c.stage, current_updated_at: nowIso,
      status: v.ok ? 'active' : 'removed',
      ...(pc ? { product: c.product } : {}),
      ...(bdeCol ? { bde_name: c.bde } : {}),
      ...(v.ok ? {} : { removed_reason: `blocked: ${v.reason}`, removed_at: nowIso }),
    }));
    const rejected = checked.filter(x => !x.v.ok);
    blockedCount = rejected.length;
    blockedSample = rejected.slice(0, 10).map(({ c, v }) => ({ email: c.email, reason: v.reason }));
    wouldAdd = toInsert.length - rejected.length;
    sample = checked.filter(x => x.v.ok).slice(0, 10).map(({ c }) => ({ fullname: c.fullname, email: c.email }));
    if (toInsert.length && !dryRun) {
      let { error } = await sb.from('email_automation_pool').upsert(toInsert, { onConflict: 'email', ignoreDuplicates: true });
      if (error && /removed_reason|removed_at|validator_override/.test(error.message || '')) {
        // The reason columns have not been added yet: save without them.
        const plain = toInsert.map(({ removed_reason, removed_at, ...rest }) => rest);
        ({ error } = await sb.from('email_automation_pool').upsert(plain, { onConflict: 'email', ignoreDuplicates: true }));
      }
      if (error) throw error;
      added = toInsert.length - rejected.length;
      for (const { c, v } of rejected) console.log(`[automation] blocked ${c.email}: ${v.reason}`);
    }
  }

  // Check-only mode (the "Check & Run Today" button): report, change nothing.
  if (dryRun) return { matched: entrants.length, added: 0, would_add: wouldAdd, would_block: blockedCount, blocked_sample: blockedSample, sample, skipped_engine_off: skippedOff };

  // Refresh current status/stage for leads already in the pool.
  let refreshed = 0;
  if (unique.length) {
    const { data: pool } = await fetchAllRows(() => sb.from('email_automation_pool').select(bdeCol ? 'id,email,lead_id,current_status,current_stage,bde_name' : 'id,email,lead_id,current_status,current_stage'));
    const changes = [];
    for (const p of pool || []) {
      const c = byEmail.get(String(p.email || '').toLowerCase());
      if (!c) continue;
      const bdeChanged = bdeCol && (p.bde_name || null) !== (c.bde || null);
      if ((p.current_status || null) !== c.status || (p.current_stage || null) !== c.stage || (!p.lead_id && c.lead_id) || bdeChanged) {
        changes.push({ email: p.email, lead_id: p.lead_id || c.lead_id, current_status: c.status, current_stage: c.stage, current_updated_at: nowIso, ...(bdeCol ? { bde_name: c.bde || null } : {}) });
      }
    }
    for (let i = 0; i < changes.length; i += 500) {
      const { error } = await sb.from('email_automation_pool').upsert(changes.slice(i, i + 500), { onConflict: 'email' });
      if (error) throw error;
    }
    refreshed = changes.length;
  }

  return { matched: entrants.length, added, blocked: blockedCount, refreshed, skipped_engine_off: skippedOff };
}

// Works out who is due their next step. Pure (no database writes), so the
// real run and the check-only mode always agree.
// Auto-remove dead addresses. Any ACTIVE pool member whose most recent send
// failed with an error from Infobip (rejected by operator / not delivered) is
// moved to 'removed' so the engine never emails them again. Sends that failed
// with no error text (send-time glitches) are left alone and retried.
async function autoRemoveBounced(dryRun = false) {
  const { data: failed, error: fErr } = await fetchAllRows(() => sb.from('email_sends').select('id,email')
    .eq('source', 'automation').eq('status', 'failed').not('error', 'is', null));
  if (fErr) throw fErr;
  const failedSet = new Set((failed || []).map(r => String(r.email || '').toLowerCase()).filter(Boolean));
  if (!failedSet.size) return { removed: 0, emails: [], sample: [] };
  const { data: active, error: aErr } = await fetchAllRows(() => sb.from('email_automation_pool').select('id,email').eq('status', 'active'));
  if (aErr) throw aErr;
  const cands = (active || []).filter(p => failedSet.has(String(p.email).toLowerCase()));
  const toRemove = [];
  for (let i = 0; i < cands.length; i += 40) {
    const chunk = cands.slice(i, i + 40);
    const { data: sends } = await sb.from('email_sends').select('email,status,error,sent_at')
      .eq('source', 'automation').in('email', chunk.map(c => c.email)).order('sent_at', { ascending: false }).limit(2000);
    const latest = new Map();
    for (const r of sends || []) { const k = String(r.email).toLowerCase(); if (!latest.has(k)) latest.set(k, r); }
    for (const c of chunk) {
      const l = latest.get(String(c.email).toLowerCase());
      if (l && l.status === 'failed' && l.error) toRemove.push({ id: c.id, email: c.email, reason: String(l.error).slice(0, 120) });
    }
  }
  if (!dryRun) {
    const nowIso = new Date().toISOString();
    for (const t of toRemove) {
      let { error } = await sb.from('email_automation_pool')
        .update({ status: 'removed', removed_reason: `bounced: ${t.reason}`, removed_at: nowIso, updated_at: nowIso }).eq('id', t.id);
      if (error && /removed_reason|removed_at/.test(error.message || '')) {
        ({ error } = await sb.from('email_automation_pool').update({ status: 'removed', updated_at: nowIso }).eq('id', t.id));
      }
      if (error) throw error;
      console.log(`[automation] auto-removed bounced ${t.email}: ${t.reason}`);
    }
  }
  return { removed: toRemove.length, emails: toRemove.map(t => t.email), sample: toRemove.slice(0, 10).map(t => ({ email: t.email, reason: t.reason })) };
}

// Auto-remove paid leads. Any ACTIVE pool member who has a first payment on
// the payments card is moved to 'removed' (reason 'paid') so the drip stops.
// Fail-safe: if the card cannot be read, nobody is removed and the run goes on.
async function autoRemovePaid() {
  try {
    const r = await fetch(METABASE_PAYMENTS_URL, { headers: { 'Accept-Encoding': 'identity' } });
    if (!r.ok) throw new Error(`Payments card HTTP ${r.status}`);
    const rows = await r.json();
    if (!Array.isArray(rows)) throw new Error('Payments card returned an unexpected response');
    const paidIds = new Set(rows.filter(x => x.lead_id != null).map(x => String(x.lead_id).replace(/\D/g, '')).filter(Boolean));
    if (!paidIds.size) return { removed: 0, emails: [], sample: [] };
    const { data: active, error } = await fetchAllRows(() => sb.from('email_automation_pool').select('id,email,lead_id').eq('status', 'active'));
    if (error) throw error;
    const hit = (active || []).filter(p => p.lead_id && paidIds.has(String(p.lead_id).replace(/\D/g, '')));
    const nowIso = new Date().toISOString();
    const ids = hit.map(h => h.id);
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      let { error: uErr } = await sb.from('email_automation_pool')
        .update({ status: 'removed', removed_reason: 'paid', removed_at: nowIso, updated_at: nowIso }).in('id', chunk);
      if (uErr && /removed_reason|removed_at/.test(uErr.message || '')) {
        ({ error: uErr } = await sb.from('email_automation_pool').update({ status: 'removed', updated_at: nowIso }).in('id', chunk));
      }
      if (uErr) throw uErr;
    }
    if (hit.length) console.log(`[automation] auto-removed ${hit.length} paid lead(s)`);
    return { removed: hit.length, emails: hit.map(h => h.email), sample: hit.slice(0, 10).map(h => ({ email: h.email })) };
  } catch (e) {
    console.log(`[automation] paid-lead check skipped: ${e.message}`);
    return { removed: 0, emails: [], sample: [], skipped: String(e.message || e).slice(0, 120) };
  }
}

function computeDue(pool, sequence, unsubSet, now) {
  const due = [];
  const toComplete = [];
  const toRemove = []; // unsubscribed mid-sequence — distinct from finishing the sequence
  for (const contact of pool) {
    if (unsubSet.has(contact.email.toLowerCase())) { toRemove.push(contact.id); continue; }
    if (!contact.validator_override && !validateEmailStatic(contact.email).ok) { toRemove.push(contact.id); continue; } // bad address — never email (unless pushed by hand)

    const nextStepNum = contact.current_step + 1;
    const step = sequence.find(s => s.step_number === nextStepNum);
    if (!step) { toComplete.push(contact.id); continue; } // sequence exhausted

    if (contact.current_step === 0) { due.push({ contact, step }); continue; } // never sent — due immediately

    const prevStep = sequence.find(s => s.step_number === contact.current_step);
    const delayDays = prevStep?.delay_days || 1;
    const daysSince = istDayNumber(now) - istDayNumber(new Date(contact.last_sent_at).getTime());
    if (daysSince >= delayDays) due.push({ contact, step });
  }
  return { due, toComplete, toRemove };
}

// Manual push (the "Bad emails" panel). Puts the chosen addresses back to
// active and marks them as manually approved, so the format rules do not
// remove them again. Never touches unsubscribed or bounced addresses.
async function reactivateForPush(emails) {
  const { data: rows, error } = await sb.from('email_automation_pool').select('id,email,status').in('email', emails);
  if (error) throw error;
  const { data: unsubs } = await sb.from('email_unsubscribes').select('email').in('email', emails);
  const unsub = new Set((unsubs || []).map(u => String(u.email || '').toLowerCase()));
  const { data: bounced } = await sb.from('email_sends').select('email')
    .eq('source', 'automation').eq('status', 'failed').not('error', 'is', null).in('email', emails);
  const bounce = new Set((bounced || []).map(b => String(b.email || '').toLowerCase()));

  const byEmail = new Map((rows || []).map(r => [String(r.email).toLowerCase(), r]));
  const ids = [], activated = [], rejected = [];
  for (const email of emails) {
    const r = byEmail.get(email);
    if (!r) rejected.push({ email, reason: 'not in the pool' });
    else if (unsub.has(email)) rejected.push({ email, reason: 'unsubscribed' });
    else if (bounce.has(email)) rejected.push({ email, reason: 'bounced earlier — a dead address' });
    else if (r.status !== 'removed') rejected.push({ email, reason: `already ${r.status}` });
    else { ids.push(r.id); activated.push(email); }
  }
  if (ids.length) {
    const { error: upErr } = await sb.from('email_automation_pool')
      .update({ status: 'active', validator_override: true, removed_reason: null, updated_at: new Date().toISOString() }).in('id', ids);
    if (upErr) {
      if (/validator_override|removed_reason/.test(upErr.message || '')) throw new Error('Run the SQL step first (adds the removed_reason / validator_override columns), then push again.');
      throw upErr;
    }
  }
  return { activated, rejected };
}

// Two separate daily moments, driven by `phase` in the POST body (see
// cron/index.js for the schedule):
//  - phase 'sync' — 3PM IST. Pulls Metabase, adds newly-matched contacts
//    to the pool. Always runs regardless of engine status, so the pool
//    count on the page stays live either way. Does NOT send anything.
//  - phase 'send' — normally 8PM IST (within the requested 5pm-6am sending
//    window). Only runs if the engine is 'running': works out who's due
//    their next sequence step (never sent -> due for step 1 immediately;
//    sent step N -> due for step N+1 once `delay_days` of step N has
//    passed since last_sent_at) and sends, up to MAX_PER_TICK.
//  - phase 'both' (default, e.g. the "Run Now" button) — runs sync then
//    send back to back, for manual testing.
async function readEngineStates() {
  const { data } = await sb.from('email_automation_state').select('*');
  return new Map((data || []).map(r => [r.id, r]));
}

// One product's pass: its own sequence, its own pool, its own engine. A lead is only ever
// emailed from the sequence of the product they belong to.
async function runProduct({ product, pc, phase, pushInfo, unsubSet, baseUrl, notifyUrl, cap }) {
  const bdeCol = await hasBdeCol();
  const { data: sequence, error: seqErr } = await scoped(sb.from('email_automation_sequence')
    .select('*, email_drafts(id,subject,body,from_name)'), product, pc).order('step_number', { ascending: true });
  if (seqErr) throw seqErr;
  if (!sequence?.length) return { skipped: 'no sequence configured', due: 0, sent: 0, failed: 0, completed: 0, removed: 0 };

  const { data: pool, error: poolErr } = pushInfo
    ? (pushInfo.activated.length
        ? await fetchAllRows(() => scoped(sb.from('email_automation_pool').select('*').eq('status', 'active').in('email', pushInfo.activated), product, pc))
        : { data: [], error: null })
    : await fetchAllRows(() => scoped(sb.from('email_automation_pool').select('*').eq('status', 'active'), product, pc));
  if (poolErr) throw poolErr;
  // Belt and braces: never touch a lead tagged with another product.
  const mine = (pool || []).filter(c => !pc || c.product === product);

  const { due, toComplete, toRemove } = computeDue(mine, sequence, unsubSet, Date.now());

  await Promise.all([
    toComplete.length ? sb.from('email_automation_pool').update({ status: 'completed', updated_at: new Date().toISOString() }).in('id', toComplete) : null,
    toRemove.length ? sb.from('email_automation_pool').update({ status: 'removed', updated_at: new Date().toISOString() }).in('id', toRemove) : null,
  ]);

  // Oldest-waiting-first so nobody gets starved by contacts that just joined.
  due.sort((a, b) => new Date(a.contact.last_sent_at || a.contact.added_at) - new Date(b.contact.last_sent_at || b.contact.added_at));

  const versionCtx = await loadVersionCtx(sb, pc ? product : null); // template versions; null = use each step's current template

  let sent = 0, failed = 0;
  const sendLogs = [];
  // Each email's log row is saved the moment it is sent (not after the whole
  // loop), so Infobip's delivery report finds its row when it arrives.
  const pendingInserts = [];
  const logRow = (row) => {
    sendLogs.push(row);
    pendingInserts.push(sb.from('email_sends').insert(row).then(({ error }) => {
      if (error) console.error('email_sends insert failed:', error.message);
    }));
  };
  const poolUpdates = [];

  for (const { contact, step } of due) {
    if (cap.remaining <= 0) break;
    const draft = resolveDraft(versionCtx, contact, step);
    if (!draft) { failed++; continue; }

    try {
      const unsubUrl = `${baseUrl}/api/email/unsubscribe?email=${encodeURIComponent(contact.email)}`;
      const bodyHtml = resolveTokens(draft.body, contact);
      const footerHtml = `<br/><hr/><p style="font-size:11px;color:#999;line-height:1.5">You're receiving this email because you opted in. <a href="${unsubUrl}">Unsubscribe</a><br/><a href="${MAPS_URL}" style="color:#999;text-decoration:underline">${FOOTER_ADDRESS}</a></p>`;
      const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${String(draft.subject || '').replace(/</g, '&lt;')}</title></head><body>${bodyHtml}${footerHtml}</body></html>`;
      const text = `${htmlToText(bodyHtml)}\n\n----\nYou're receiving this email because you opted in. Unsubscribe: ${unsubUrl}\n${FOOTER_ADDRESS}\n${MAPS_URL}`;
      // BDE name when there is a real one; otherwise the From name typed on this step's draft; otherwise the default.
      const draftFrom = String(draft.from_name == null ? '' : draft.from_name).replace(/[<>"\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
      const fallbackName = draftFrom || FALLBACK_SENDER;
      // A real BDE shows as "<first name> from TerraTern". If the first name is shorter than 4 letters,
      // the full BDE name is used instead. No real BDE keeps the draft's From name / default.
      const bdeFull = bdeCol ? (cleanBde(contact.bde_name) || '').replace(/\./g, ' ').replace(/\s+/g, ' ').trim() : ''; // a dot counts as a space ("Rahuls.R V" -> "Rahuls R V")
      const bdeFirst = bdeFull.split(' ')[0];
      const bdeShown = bdeFirst.length >= 4 ? bdeFirst : bdeFull;
      const senderName = bdeCol ? (bdeShown ? `${bdeShown} from TerraTern` : fallbackName) : draft.from_name;
      const from = `${senderName} <${process.env.INFOBIP_SENDER_EMAIL}>`;

      const { messageId } = await sendInfobipEmail({ from, to: contact.email, subject: draft.subject, html, text, notifyUrl });

      // email_sends now has infobip_message_id, so delivery/open/click reports can match this row.
      logRow({ id: messageId, infobip_message_id: messageId, draft_id: draft.id, email: contact.email, status: 'sent', sent_at: new Date().toISOString(), source: 'automation', automation_step: step.step_number });
      poolUpdates.push({ id: contact.id, current_step: step.step_number, last_sent_at: new Date().toISOString(), updated_at: new Date().toISOString() });
      sent++; cap.remaining--;
    } catch (e) {
      console.error(`automation send failed for ${contact.email}:`, e.message);
      logRow({ id: `auto_${contact.email}_err_${Date.now()}`, draft_id: draft.id, email: contact.email, status: 'failed', source: 'automation', automation_step: step.step_number });
      failed++;
    }
  }

  await Promise.all(pendingInserts);
  await Promise.all(poolUpdates.map(u => {
    const { id, ...patch } = u;
    return sb.from('email_automation_pool').update(patch).eq('id', id);
  }));
  if (sendLogs.some(l => l.status === 'sent')) {
    await Promise.all(sendLogs.filter(l => l.status === 'sent').map(l =>
      sb.rpc('bump_email_contact_stats', { p_email: l.email, p_sent: 1 }).then(() => {}).catch(() => {})
    ));
  }

  if (phase !== 'push') await sb.from('email_automation_state').update({ last_run_at: new Date().toISOString() }).eq('id', stateIdFor(product));
  return { due: due.length, sent, failed, completed: toComplete.length, removed: toRemove.length };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const phase = req.body?.phase || 'both';
    let sync = null;

    // Each product has its own engine switch. Before product_engines.sql is run there is only the
    // original switch (Opportunity Card), exactly as it was.
    const pc = await hasProductCols(sb);
    const states = await readEngineStates();
    const isOn = (product) => (pc || product === DEFAULT_PRODUCT) && states.get(stateIdFor(product))?.status === 'running';
    // A button on the page names ONE product: then only that product's engine runs (sync, due check, sends).
    // The scheduled runs send no product, so they still run every engine that is on.
    const only = req.body?.product ? productParam(req.body.product) : null;
    const isOnHere = (product) => (only ? product === only : true) && isOn(product);

    // phase 'push' — send to the addresses ticked in the "Bad emails" panel, and
    // only them. Needs the engine running, like any send.
    let pushEmails = null;
    if (phase === 'push') {
      pushEmails = [...new Set((req.body?.emails || []).map(e => String(e || '').toLowerCase().trim()).filter(Boolean))].slice(0, 100);
      if (!pushEmails.length) return res.status(400).json({ error: 'No addresses selected' });
    }

    // phase 'check' — read-only. Powers the "Check & Run Today" button for ONE product
    // (body.product, default Opportunity Card): says who is not in the pool yet and who is due,
    // sends and changes nothing. Works whatever the engine status is.
    if (phase === 'check') {
      const product = productParam(req.body?.product) || DEFAULT_PRODUCT;
      const syncCheck = await syncPoolFromMetabase(true, pc, isOn);
      const state = states.get(stateIdFor(product)) || null;
      const { data: sequence } = await scoped(sb.from('email_automation_sequence').select('step_number,delay_days'), product, pc).order('step_number', { ascending: true });
      const { data: pool, error: poolErr } = await fetchAllRows(() => scoped(sb.from('email_automation_pool').select('*').eq('status', 'active'), product, pc));
      if (poolErr) throw poolErr;
      const { data: unsubs } = await sb.from('email_unsubscribes').select('email');
      const unsubSet = new Set((unsubs || []).map(u => u.email.toLowerCase()));
      const bounceCheck = await autoRemoveBounced(true);
      const bouncedSet = new Set((bounceCheck.emails || []).map(e => e.toLowerCase()));
      const { due: dueAll } = computeDue(pool, sequence || [], unsubSet, Date.now());
      const due = dueAll.filter(d => !bouncedSet.has(String(d.contact.email).toLowerCase()));

      const istToday = new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);
      const startIso = new Date(`${istToday}T00:00:00+05:30`).toISOString();
      const countToday = (status) => sb.from('email_sends').select('id', { count: 'exact', head: true })
        .eq('source', 'automation').eq('status', status).gte('sent_at', startIso);
      const [{ count: sentToday }, { count: failedToday }] = await Promise.all([countToday('sent'), countToday('failed')]);

      return res.status(200).json({
        success: true, phase: 'check', product,
        engine: state?.status || 'stopped',
        matched_today: syncCheck.matched,
        new_leads: syncCheck.would_add || 0,
        new_leads_sample: syncCheck.sample || [],
        blocked_new: syncCheck.would_block || 0,
        blocked_sample: syncCheck.blocked_sample || [],
        skipped_engine_off: syncCheck.skipped_engine_off || {},
        due_existing: due.length,
        bounced_to_remove: bounceCheck.removed,
        bounced_sample: bounceCheck.sample,
        has_step1: (sequence || []).some(s => s.step_number === 1),
        sent_today: sentToday || 0,
        failed_today: failedToday || 0,
        last_run_at: state?.last_run_at || null,
        last_sync_at: states.get('default')?.last_sync_at || null,
      });
    }

    if (phase === 'sync' || phase === 'both') {
      sync = await syncPoolFromMetabase(false, pc, isOnHere);
      await sb.from('email_automation_state').update({
        last_sync_at: new Date().toISOString(), last_sync_matched: sync.matched, last_sync_added: sync.added,
      }).eq('id', 'default');
    }

    if (phase === 'sync') {
      return res.status(200).json({ success: true, phase, sync });
    }

    const runnable = PROGRAMS.filter(isOnHere);
    if (!runnable.length) {
      return res.status(200).json({ success: true, skipped: true, reason: only ? `${only} engine is not running` : 'no product engine is running', phase, sync });
    }

    let pushInfo = null;
    if (phase === 'push') pushInfo = await reactivateForPush(pushEmails);
    let autoRemoved = { removed: 0, emails: [], sample: [] };
    if (phase !== 'push') autoRemoved = await autoRemoveBounced(false);
    let paidRemoved = { removed: 0, emails: [], sample: [] };
    if (phase !== 'push') paidRemoved = await autoRemovePaid();

    const { data: unsubs } = await sb.from('email_unsubscribes').select('email');
    const unsubSet = new Set((unsubs || []).map(u => u.email.toLowerCase()));
    const baseUrl = process.env.PUBLIC_BASE_URL || 'https://terratern-email-infobip.vercel.app';
    const notifyUrl = `${baseUrl}/api/email/webhook-infobip`;

    const total = { due: 0, sent: 0, failed: 0, completed: 0, removed: 0 };
    const byProduct = [];
    let anyCapped = false;
    for (const product of runnable) {
      const cap = { remaining: MAX_PER_TICK }; // each product has its own safety cap, so one product can never use up another's sends
      const r = await runProduct({ product, pc, phase, pushInfo, unsubSet, baseUrl, notifyUrl, cap });
      for (const k of Object.keys(total)) total[k] += r[k] || 0;
      if (cap.remaining <= 0 && (r.due || 0) > (r.sent || 0)) anyCapped = true;
      byProduct.push({ product, ...r });
    }

    return res.status(200).json({
      success: true, phase, sync, ...total,
      auto_removed: autoRemoved.removed, auto_removed_sample: autoRemoved.sample,
      paid_removed: paidRemoved.removed, paid_removed_skipped: paidRemoved.skipped || null,
      capped: anyCapped,
      by_product: byProduct,
      ...(pushInfo ? { push: { requested: pushEmails.length, activated: pushInfo.activated.length, rejected: pushInfo.rejected, waiting: Math.max(0, pushInfo.activated.length - total.due) } } : {}),
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
