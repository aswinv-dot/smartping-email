import { createClient } from '@supabase/supabase-js';
import { verifySession } from '../../../../lib/crmSession';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  process.env.SUPABASE_KEY
);

// Conversions Journey (read-only — nothing is written anywhere).
//   GET ?mode=funnel[&from=YYYY-MM-DD&to=YYYY-MM-DD]  drip funnel, optionally for leads that joined in that range
//   GET ?mode=paid[&from&to]                          leads who paid, with a short summary each
//   GET ?mode=cohorts[&month=YYYY-MM&program=...]    cohort table (month of webinar attended x program)
//   (funnel and paid also accept &month= and &program= to show only that cohort)
//   GET ?mode=lead&q=<email | lead id | name>         search; one match returns the full journey
//   GET ?mode=lead&id=<pool id>                       the full journey of one lead
// Payment data: the same payments card the conversion report uses.
// Attended date/time: the same webinar card the drip syncs from.
const PAYMENTS_URL = 'https://metabase.terratern.com/api/public/card/b139af14-a821-472d-8e20-32397def7818/query/json';
const WEBINAR_URL = 'https://metabase.terratern.com/api/public/card/d14792bd-69e5-4d64-b693-1f70153724d0/query/json';
const IST_MS = 330 * 60000;
const DAY_MS = 86400000;

// Cohorts = month of the webinar ATTENDED date x program (webinar title contains
// opportunity / health / canad / australia). They come from a separate public
// Metabase card (SQL in cohort_card.sql) whose link is set in Vercel as
// METABASE_COHORT_URL. Without it, cohort filters are simply off.
// Card columns: lead_id, program, month (YYYY-MM), attended_date, first_payment_at.
const PROGRAMS = ['Opportunity Card', 'Nurses & Physiotherapists', 'Canada PR', 'Australia PR'];
let cohortCache = { at: 0, rows: null };

// This page lists names, emails and payments, so the API checks the CRM login
// cookie itself (the middleware leaves /api/* open for the cron worker).
async function signedIn(req) {
  const user = process.env.CRM_USERNAME, pass = process.env.CRM_PASSWORD, secret = process.env.SESSION_SECRET;
  if ((!user || !pass) && !secret) return true; // same fail-open as middleware
  const v = req.cookies && req.cookies.crm_auth;
  if (!v) return false;
  if (v.startsWith('v1.')) return !!(secret && (await verifySession(v, secret)));
  return !!(user && pass && v === Buffer.from(`${user}:${pass}`).toString('base64'));
}

const digits = (v) => String(v == null ? '' : v).replace(/\D/g, '');
const istDayKey = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 10);
const dayStartMs = (key) => Date.parse(`${key}T00:00:00+05:30`);

// Metabase times arrive as ISO with offset, naive "YYYY-MM-DD HH:MM[:SS]" (read as IST),
// date-only, or "November 22, 2026, 6:18 PM". Returns { ms, dateOnly } or null.
function parseCardTime(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}.*([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) {
    const ms = Date.parse(s.replace(' ', 'T'));
    return isNaN(ms) ? null : { ms, dateOnly: false };
  }
  let m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s);
  if (m) return { ms: Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4] || '00'}+05:30`), dateOnly: false };
  m = /^(\d{4}-\d{2}-\d{2})$/.exec(s);
  if (m) return { ms: dayStartMs(m[1]), dateOnly: true };
  const hasTime = /\d{1,2}:\d{2}/.test(s);
  const ms = Date.parse(`${s} GMT+0530`);
  if (isNaN(ms)) return null;
  return { ms, dateOnly: !hasTime };
}

async function fetchAll(build) {
  let all = [], from = 0;
  for (;;) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw error;
    all = all.concat(data || []);
    if (!data || data.length < 1000) break;
    from += 1000;
  }
  return all;
}

async function loadPayments() {
  const r = await fetch(PAYMENTS_URL, { headers: { 'Accept-Encoding': 'identity' } });
  if (!r.ok) throw new Error(`Payments card HTTP ${r.status}`);
  const rows = await r.json();
  const map = new Map();
  for (const x of Array.isArray(rows) ? rows : []) {
    const id = digits(x.lead_id);
    if (!id) continue;
    const t = parseCardTime(x.first_payment_date);
    if (!t) continue;
    const prev = map.get(id);
    if (!prev || t.ms < prev.ms) map.set(id, { ms: t.ms, dateOnly: t.dateOnly, amount: Number(x.first_payment_amount) || null });
  }
  return map;
}

// Payment with no time of day is placed at the END of that IST day.
const paidMs = (p) => (p.dateOnly ? p.ms + DAY_MS - 1000 : p.ms);

async function loadCohortRows() {
  const url = process.env.METABASE_COHORT_URL;
  if (!url) return null;
  if (cohortCache.rows && Date.now() - cohortCache.at < 5 * 60000) return cohortCache.rows;
  const r = await fetch(url, { headers: { 'Accept-Encoding': 'identity' } });
  if (!r.ok) throw new Error(`Cohort card HTTP ${r.status}`);
  const raw = await r.json();
  if (!Array.isArray(raw)) throw new Error('Cohort card returned an unexpected response');
  const rows = [];
  for (const x of raw) {
    const id = digits(x.lead_id);
    const program = String(x.program || '').trim();
    if (!id || !PROGRAMS.includes(program)) continue;
    const at = parseCardTime(x.attended_date);
    if (!at) continue;
    const attKey = istDayKey(at.ms);
    const pay = parseCardTime(x.first_payment_at);
    const month = /^\d{4}-\d{2}/.test(String(x.month || '')) ? String(x.month).slice(0, 7) : attKey.slice(0, 7);
    rows.push({ id, program, month, attKey, paid: !!(pay && istDayKey(pay.ms) >= attKey) });
  }
  cohortCache = { at: Date.now(), rows };
  return rows;
}

// Lead ids (digits) in the chosen cohort; null = no cohort filter.
function cohortLeadSet(rows, month, program) {
  if (!rows || (!month && !program)) return null;
  const set = new Set();
  for (const r of rows) if ((!month || r.month === month) && (!program || r.program === program)) set.add(r.id);
  return set;
}
const inCohort = (set, p) => !set || (p.lead_id && set.has(digits(p.lead_id)));

async function loadAttended() {
  try {
    const r = await fetch(WEBINAR_URL, { headers: { 'Accept-Encoding': 'identity' } });
    if (!r.ok) return new Map();
    const rows = await r.json();
    const map = new Map();
    for (const x of Array.isArray(rows) ? rows : []) {
      if (String(x.webinar_attended || '').trim().toLowerCase() !== 'yes') continue;
      const t = parseCardTime(x.webinar_time_ist) || parseCardTime(x.last_attended_date);
      if (!t) continue;
      const keys = [digits(x.lead_id) && `id:${digits(x.lead_id)}`, x.email && `em:${String(x.email).toLowerCase().trim()}`].filter(Boolean);
      for (const k of keys) { const prev = map.get(k); if (!prev || t.ms > prev.ms) map.set(k, t); }
    }
    return map;
  } catch (e) { return new Map(); }
}
const attendedFor = (map, pool) => (pool.lead_id && map.get(`id:${digits(pool.lead_id)}`)) || map.get(`em:${String(pool.email).toLowerCase()}`) || null;

async function loadVersions() {
  try {
    const { data, error } = await sb.from('email_step_versions').select('draft_id,version_label');
    if (error) return new Map();
    return new Map((data || []).map(v => [String(v.draft_id), v.version_label]));
  } catch (e) { return new Map(); }
}

const iso = (v) => (v ? new Date(v).toISOString() : null);
const hoursBetween = (a, b) => Math.round(((a - b) / 3600000) * 10) / 10;

// What happened around the payment, from a lead's emails (sorted by sent time).
function paySummary(sends, pay) {
  const p = paidMs(pay);
  const before = sends.filter(s => s.sentMs < p);
  const opens = [], clicks = [];
  for (const s of sends) {
    if (s.openMs && s.openMs < p) opens.push({ ms: s.openMs, step: s.step });
    if (s.clickMs && s.clickMs < p) clicks.push({ ms: s.clickMs, step: s.step });
  }
  const last = (a) => (a.length ? a.reduce((x, y) => (y.ms > x.ms ? y : x)) : null);
  const lo = last(opens), lc = last(clicks);
  return {
    emails_before: before.length,
    emails_after: sends.length - before.length,
    opens_before: opens.length,
    clicks_before: clicks.length,
    last_open_step: lo ? lo.step : null, last_open_hours_before: lo ? hoursBetween(p, lo.ms) : null,
    last_click_step: lc ? lc.step : null, last_click_hours_before: lc ? hoursBetween(p, lc.ms) : null,
  };
}

function toSend(r, versions) {
  const sentMs = Date.parse(r.sent_at);
  return {
    step: r.automation_step, version: versions.get(String(r.draft_id)) || null, status: r.status,
    sentMs, openMs: r.opened_at ? Date.parse(r.opened_at) : null, clickMs: r.clicked_at ? Date.parse(r.clicked_at) : null,
    delivMs: r.delivered_at ? Date.parse(r.delivered_at) : null,
  };
}

async function readSends(pageBuilder) {
  return fetchAll(() => pageBuilder(sb.from('email_sends')
    .select('email,automation_step,draft_id,sent_at,delivered_at,opened_at,clicked_at,status')
    .eq('source', 'automation').order('sent_at', { ascending: true })));
}

function inRange(addedAt, from, to) {
  if (!from && !to) return true;
  const d = istDayKey(Date.parse(addedAt));
  return (!from || d >= from) && (!to || d <= to);
}

async function funnel(from, to, cset) {
  const [poolAll, payMap, sendRows] = await Promise.all([
    fetchAll(() => sb.from('email_automation_pool').select('id,email,lead_id,status,added_at,removed_reason').order('id', { ascending: true })),
    loadPayments(),
    readSends((q) => q.order('id', { ascending: true })),
  ]);
  const pool = poolAll.filter(p => inRange(p.added_at, from, to) && inCohort(cset, p));
  const sendsBy = new Map();
  for (const r of sendRows) {
    const k = String(r.email || '').toLowerCase();
    if (!sendsBy.has(k)) sendsBy.set(k, []);
    sendsBy.get(k).push(toSend(r, new Map()));
  }
  const f = { in_pool: pool.length, emailed: 0, delivered: 0, opened: 0, clicked: 0, paid: 0 };
  const status = { active: 0, completed: 0, removed_paid: 0, removed_bounced: 0, removed_blocked: 0, removed_other: 0 };
  let paidBeforeEntry = 0, paidOpenedBefore = 0, paidClickedBefore = 0, paidOpenedWithin48h = 0, paidNeverOpened = 0;
  for (const p of pool) {
    const sends = sendsBy.get(String(p.email).toLowerCase()) || [];
    const ok = sends.filter(s => s.status !== 'failed');
    if (ok.length) f.emailed++;
    if (sends.some(s => s.delivMs)) f.delivered++;
    if (sends.some(s => s.openMs)) f.opened++;
    if (sends.some(s => s.clickMs)) f.clicked++;
    if (p.status === 'active') status.active++;
    else if (p.status === 'completed') status.completed++;
    else if (p.status === 'removed') {
      const rr = String(p.removed_reason || '');
      if (rr === 'paid') status.removed_paid++;
      else if (rr.startsWith('bounced')) status.removed_bounced++;
      else if (rr.startsWith('blocked')) status.removed_blocked++;
      else status.removed_other++;
    }
    const pay = p.lead_id ? payMap.get(digits(p.lead_id)) : null;
    if (pay) {
      if (istDayKey(pay.ms) < istDayKey(Date.parse(p.added_at))) { paidBeforeEntry++; continue; }
      f.paid++;
      const sum = paySummary(sends, pay);
      if (sum.opens_before) paidOpenedBefore++; else paidNeverOpened++;
      if (sum.clicks_before) paidClickedBefore++;
      if (sum.last_open_hours_before != null && sum.last_open_hours_before <= 48) paidOpenedWithin48h++;
    }
  }
  return {
    from: from || null, to: to || null, funnel: f, status,
    paid_summary: { paid: f.paid, opened_before_paying: paidOpenedBefore, never_opened_before_paying: paidNeverOpened,
      clicked_before_paying: paidClickedBefore, opened_within_48h_before_paying: paidOpenedWithin48h, paid_before_entry: paidBeforeEntry },
  };
}

async function paidList(from, to, cset) {
  const [poolAll, payMap, attendedMap, versions] = await Promise.all([
    fetchAll(() => sb.from('email_automation_pool').select('id,email,fullname,lead_id,status,added_at,removed_reason').order('id', { ascending: true })),
    loadPayments(), loadAttended(), loadVersions(),
  ]);
  const paidPool = poolAll.filter(p => inRange(p.added_at, from, to) && inCohort(cset, p) && p.lead_id && payMap.has(digits(p.lead_id)));
  const out = [];
  const rows = paidPool.length ? await readSends((q) => q.order('id', { ascending: true })) : [];
  const by = new Map();
  for (const r of rows) { const k = String(r.email || '').toLowerCase(); if (!by.has(k)) by.set(k, []); by.get(k).push(toSend(r, versions)); }
  for (const p of paidPool) {
    const pay = payMap.get(digits(p.lead_id));
    const sends = (by.get(String(p.email).toLowerCase()) || []).sort((x, y) => x.sentMs - y.sentMs);
    const att = attendedFor(attendedMap, p);
    out.push({
      id: p.id, lead_id: p.lead_id, name: p.fullname, email: p.email, pool_status: p.status,
      entered: iso(p.added_at), attended: att ? { t: iso(att.ms), date_only: att.dateOnly } : null,
      paid: { t: iso(paidMs(pay)), date_only: pay.dateOnly, amount: pay.amount },
      paid_before_entry: istDayKey(pay.ms) < istDayKey(Date.parse(p.added_at)),
      ...paySummary(sends, pay),
    });
  }
  out.sort((a, b) => String(b.paid.t).localeCompare(String(a.paid.t)));
  return { count: out.length, leads: out.slice(0, 400) };
}

async function cohortsMode(month, program) {
  const rows = await loadCohortRows();
  if (!rows) return { enabled: false };
  const months = [...new Set(rows.map(r => r.month))].sort().reverse();
  const programs = PROGRAMS.filter(p => rows.some(r => r.program === p));
  const [poolAll, sendRows] = await Promise.all([
    fetchAll(() => sb.from('email_automation_pool').select('id,email,lead_id').order('id', { ascending: true })),
    readSends((q) => q.order('id', { ascending: true })),
  ]);
  const flags = new Map();
  for (const r of sendRows) {
    const k = String(r.email || '').toLowerCase();
    const f = flags.get(k) || { opened: false, clicked: false };
    if (r.opened_at) f.opened = true;
    if (r.clicked_at) f.clicked = true;
    flags.set(k, f);
  }
  const poolBy = new Map();
  for (const p of poolAll) if (p.lead_id) poolBy.set(digits(p.lead_id), p);
  const groups = new Map();
  for (const r of rows) {
    if ((month && r.month !== month) || (program && r.program !== program)) continue;
    const k = `${r.month}|${r.program}`;
    const g = groups.get(k) || { month: r.month, program: r.program, attended: 0, in_drip: 0, opened: 0, clicked: 0, paid: 0 };
    g.attended++;
    if (r.paid) g.paid++;
    const p = poolBy.get(r.id);
    if (p) {
      g.in_drip++;
      const f = flags.get(String(p.email).toLowerCase());
      if (f && f.opened) g.opened++;
      if (f && f.clicked) g.clicked++;
    }
    groups.set(k, g);
  }
  const out = [...groups.values()].sort((a, b) => b.month.localeCompare(a.month) || PROGRAMS.indexOf(a.program) - PROGRAMS.indexOf(b.program));
  const totals = out.reduce((t, g) => { for (const k of ['attended', 'in_drip', 'opened', 'clicked', 'paid']) t[k] += g[k]; return t; }, { attended: 0, in_drip: 0, opened: 0, clicked: 0, paid: 0 });
  return { enabled: true, months, programs, rows: out, totals };
}

async function findPool(q, id) {
  const cols = 'id,email,fullname,mobile,lead_id,status,current_step,added_at,removed_reason,removed_at';
  if (id) {
    const { data, error } = await sb.from('email_automation_pool').select(cols).eq('id', id).limit(1);
    if (error) throw error;
    return data || [];
  }
  const term = String(q || '').trim();
  if (!term) return [];
  const found = new Map();
  const add = (rows) => (rows || []).forEach(r => found.set(r.id, r));
  const safe = term.replace(/[%_,()]/g, ' ').trim();
  if (/^\d+$/.test(term)) {
    const r1 = await sb.from('email_automation_pool').select(cols).eq('lead_id', term).limit(15);
    if (r1.error) throw r1.error; add(r1.data);
  }
  if (safe) {
    const r2 = await sb.from('email_automation_pool').select(cols).ilike('email', `%${safe}%`).limit(15);
    if (r2.error) throw r2.error; add(r2.data);
    const r3 = await sb.from('email_automation_pool').select(cols).ilike('fullname', `%${safe}%`).limit(15);
    if (r3.error) throw r3.error; add(r3.data);
  }
  return [...found.values()].slice(0, 15);
}

async function leadJourney(p) {
  const [payMap, attendedMap, versions] = await Promise.all([loadPayments().catch(() => new Map()), loadAttended(), loadVersions()]);
  const rows = await fetchAll(() => sb.from('email_sends')
    .select('email,automation_step,draft_id,sent_at,delivered_at,opened_at,clicked_at,status,error')
    .eq('source', 'automation').ilike('email', p.email).order('sent_at', { ascending: true }));
  const mine = rows.filter(r => String(r.email).toLowerCase() === String(p.email).toLowerCase());
  const sends = mine.map(r => toSend(r, versions)).sort((a, b) => a.sentMs - b.sentMs);
  const att = attendedFor(attendedMap, p);
  const pay = p.lead_id ? payMap.get(digits(p.lead_id)) : null;

  const events = [];
  if (att) events.push({ type: 'attended', t: iso(att.ms), date_only: att.dateOnly, sort: att.ms });
  events.push({ type: 'entered', t: iso(p.added_at), sort: Date.parse(p.added_at) });
  for (const s of sends) {
    events.push({
      type: 'email', step: s.step, version: s.version, status: s.status, sort: s.sentMs,
      sent: iso(s.sentMs), delivered: s.delivMs ? iso(s.delivMs) : null,
      opened: s.openMs ? iso(s.openMs) : null, clicked: s.clickMs ? iso(s.clickMs) : null,
    });
  }
  let summary = null;
  if (pay) {
    const t = paidMs(pay);
    events.push({ type: 'paid', t: iso(t), date_only: pay.dateOnly, amount: pay.amount, sort: t });
    summary = paySummary(sends, pay);
    summary.days_attended_to_paid = att ? Math.round((dayStartMs(istDayKey(pay.ms)) - dayStartMs(istDayKey(att.ms))) / DAY_MS) : null;
  }
  if (p.status === 'removed' && p.removed_at) events.push({ type: 'removed', t: iso(p.removed_at), reason: p.removed_reason || null, sort: Date.parse(p.removed_at) });
  events.sort((a, b) => a.sort - b.sort);
  events.forEach(e => delete e.sort);
  return {
    lead: { id: p.id, lead_id: p.lead_id, name: p.fullname, email: p.email, pool_status: p.status, current_step: p.current_step },
    paid: !!pay, summary, events,
  };
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!(await signedIn(req))) return res.status(401).json({ error: 'Please sign in again' });
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { mode = 'funnel', q, id } = req.query;
    const okDay = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
    const from = okDay(req.query.from), to = okDay(req.query.to);
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : null;
    const program = PROGRAMS.includes(String(req.query.program || '')) ? String(req.query.program) : null;
    if (mode === 'cohorts') return res.status(200).json({ success: true, ...(await cohortsMode(month, program)) });
    if (mode === 'funnel' || mode === 'paid') {
      let cset = null;
      if (month || program) cset = cohortLeadSet(await loadCohortRows(), month, program);
      if (mode === 'funnel') return res.status(200).json({ success: true, ...(await funnel(from, to, cset)) });
      return res.status(200).json({ success: true, ...(await paidList(from, to, cset)) });
    }
    if (mode === 'lead') {
      const found = await findPool(q, id);
      if (!found.length) return res.status(200).json({ success: true, matches: [] });
      if (found.length > 1) {
        return res.status(200).json({ success: true, matches: found.map(f => ({ id: f.id, name: f.fullname, email: f.email, lead_id: f.lead_id, pool_status: f.status })) });
      }
      return res.status(200).json({ success: true, ...(await leadJourney(found[0])) });
    }
    return res.status(400).json({ error: 'Unknown mode' });
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
}
