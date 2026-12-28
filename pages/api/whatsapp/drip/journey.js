import { PROGRAMS, digits, istDayKey, dayStartMs, DAY_MS, parseCardTime, loadCohortRows, productParam } from '../../../../lib/productFilter';
import { wsb as sb, moneyNum, fetchAllRows, signedIn } from '../../../../lib/waDrip';

// WhatsApp Conversions Journey (read-only — nothing is written anywhere).
//   GET ?mode=funnel[&from&to][&month][&product]   drip funnel for leads who joined in that range
//   GET ?mode=paid[&from&to][&month][&product]     leads who paid, with a short summary each
//   GET ?mode=cohorts[&month][&product]            webinar attended month x program
//   GET ?mode=lead&q=<phone | lead id | email | name>   search; one match returns the full journey
//   GET ?mode=lead&id=<pool id>                    the full journey of one lead
// Same payments card and rules as the email Conversions Journey. No delivered/read data yet.
const PAYMENTS_URL = 'https://metabase.terratern.com/api/public/card/b139af14-a821-472d-8e20-32397def7818/query/json';
const WEBINAR_URL = 'https://metabase.terratern.com/api/public/card/d14792bd-69e5-4d64-b693-1f70153724d0/query/json';

async function fetchAll(build) {
  const r = await fetchAllRows(build);
  if (r.error) throw r.error;
  return r.data;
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
    if (!prev || t.ms < prev.ms) map.set(id, { ms: t.ms, dateOnly: t.dateOnly, amount: moneyNum(x.first_payment_amount) || null });
  }
  return map;
}

const paidMs = (p) => (p.dateOnly ? p.ms + DAY_MS - 1000 : p.ms);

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
      const keys = [digits(x.lead_id) && `id:${digits(x.lead_id)}`].filter(Boolean);
      for (const k of keys) { const prev = map.get(k); if (!prev || t.ms > prev.ms) map.set(k, t); }
    }
    return map;
  } catch (e) { return new Map(); }
}
const attendedFor = (map, p) => (p.lead_id && map.get(`id:${digits(p.lead_id)}`)) || null;

const iso = (v) => (v ? new Date(v).toISOString() : null);

function paySummary(sends, pay) {
  const p = paidMs(pay);
  const ok = sends.filter(s => s.status === 'sent');
  const before = ok.filter(s => s.sentMs < p);
  return {
    messages_before: before.length,
    messages_after: ok.length - before.length,
    last_step_before: before.length ? Math.max(...before.map(s => s.step)) : null,
    hours_last_message_to_pay: before.length ? Math.round(((p - Math.max(...before.map(s => s.sentMs))) / 3600000) * 10) / 10 : null,
  };
}
const toSend = (r) => ({ step: r.step_number, status: r.status, error: r.error || null, campaign: r.campaign_name || null, sentMs: Date.parse(r.sent_at) });

function inRange(addedAt, from, to) {
  if (!from && !to) return true;
  const d = istDayKey(Date.parse(addedAt));
  return (!from || d >= from) && (!to || d <= to);
}

const POOL_COLS = 'id,phone,fullname,email,lead_id,product,bde_name,status,current_step,added_at,removed_reason,removed_at';
const sendsByPhone = (rows) => {
  const by = new Map();
  for (const r of rows) { if (!by.has(r.phone)) by.set(r.phone, []); by.get(r.phone).push(toSend(r)); }
  return by;
};
const SEND_COLS = 'phone,step_number,campaign_name,status,error,sent_at';

async function funnel(from, to, cset, prod) {
  const [poolAll, payMap, sendRows] = await Promise.all([
    fetchAll(() => sb.from('wa_drip_pool').select(POOL_COLS).order('id', { ascending: true })),
    loadPayments(),
    fetchAll(() => sb.from('wa_drip_sends').select(SEND_COLS).order('id', { ascending: true })),
  ]);
  const pool = poolAll.filter(p => (!prod || p.product === prod) && inRange(p.added_at, from, to) && inCohort(cset, p));
  const by = sendsByPhone(sendRows);
  const f = { in_pool: pool.length, messaged: 0, step1: 0, step2: 0, step3: 0, paid: 0 };
  const status = { active: 0, completed: 0, removed_paid: 0, removed_optout: 0, removed_other: 0 };
  let paidBeforeEntry = 0, paidMessaged = 0, paidNotMessaged = 0;
  for (const p of pool) {
    const sent = (by.get(p.phone) || []).filter(s => s.status === 'sent');
    if (sent.length) f.messaged++;
    for (const n of [1, 2, 3]) if (sent.some(s => s.step === n)) f['step' + n]++;
    if (p.status === 'active') status.active++;
    else if (p.status === 'completed') status.completed++;
    else if (p.status === 'removed') {
      const rr = String(p.removed_reason || '');
      if (rr === 'paid') status.removed_paid++;
      else if (rr.startsWith('opted out') || rr.startsWith('optout') || rr.startsWith('opt')) status.removed_optout++;
      else status.removed_other++;
    }
    const pay = p.lead_id ? payMap.get(digits(p.lead_id)) : null;
    if (pay) {
      if (istDayKey(pay.ms) < istDayKey(Date.parse(p.added_at))) { paidBeforeEntry++; continue; }
      f.paid++;
      if (paySummary(by.get(p.phone) || [], pay).messages_before > 0) paidMessaged++; else paidNotMessaged++;
    }
  }
  return {
    from: from || null, to: to || null, funnel: f, status,
    paid_summary: { paid: f.paid, messaged_before_paying: paidMessaged, not_messaged_before_paying: paidNotMessaged, paid_before_entry: paidBeforeEntry },
  };
}

async function paidList(from, to, cset, prod) {
  const [poolAll, payMap, attendedMap] = await Promise.all([
    fetchAll(() => sb.from('wa_drip_pool').select(POOL_COLS).order('id', { ascending: true })),
    loadPayments(), loadAttended(),
  ]);
  const paidPool = poolAll.filter(p => (!prod || p.product === prod) && inRange(p.added_at, from, to) && inCohort(cset, p) && p.lead_id && payMap.has(digits(p.lead_id)));
  const rows = paidPool.length ? await fetchAll(() => sb.from('wa_drip_sends').select(SEND_COLS).order('id', { ascending: true })) : [];
  const by = sendsByPhone(rows);
  const out = paidPool.map(p => {
    const pay = payMap.get(digits(p.lead_id));
    const sends = (by.get(p.phone) || []).sort((x, y) => x.sentMs - y.sentMs);
    const att = attendedFor(attendedMap, p);
    return {
      id: p.id, lead_id: p.lead_id, name: p.fullname, phone: p.phone, product: p.product, pool_status: p.status,
      entered: iso(p.added_at), attended: att ? { t: iso(att.ms), date_only: att.dateOnly } : null,
      paid: { t: iso(paidMs(pay)), date_only: pay.dateOnly, amount: pay.amount },
      paid_before_entry: istDayKey(pay.ms) < istDayKey(Date.parse(p.added_at)),
      ...paySummary(sends, pay),
    };
  });
  out.sort((a, b) => String(b.paid.t).localeCompare(String(a.paid.t)));
  return { count: out.length, leads: out.slice(0, 400) };
}

async function cohortsMode(month, program) {
  const rows = await loadCohortRows();
  if (!rows) return { enabled: false };
  const months = [...new Set(rows.map(r => r.month))].sort().reverse();
  const programs = PROGRAMS.filter(p => rows.some(r => r.program === p));
  const [poolAll, sendRows] = await Promise.all([
    fetchAll(() => sb.from('wa_drip_pool').select('id,phone,lead_id').order('id', { ascending: true })),
    fetchAll(() => sb.from('wa_drip_sends').select('phone,status').eq('status', 'sent').order('id', { ascending: true })),
  ]);
  const messaged = new Set(sendRows.map(s => s.phone));
  const poolBy = new Map();
  for (const p of poolAll) if (p.lead_id) poolBy.set(digits(p.lead_id), p);
  const groups = new Map();
  for (const r of rows) {
    if ((month && r.month !== month) || (program && r.program !== program)) continue;
    const k = `${r.month}|${r.program}`;
    const g = groups.get(k) || { month: r.month, program: r.program, attended: 0, in_drip: 0, messaged: 0, paid: 0 };
    g.attended++;
    if (r.paid) g.paid++;
    const p = poolBy.get(r.id);
    if (p) { g.in_drip++; if (messaged.has(p.phone)) g.messaged++; }
    groups.set(k, g);
  }
  const out = [...groups.values()].sort((a, b) => b.month.localeCompare(a.month) || PROGRAMS.indexOf(a.program) - PROGRAMS.indexOf(b.program));
  const totals = out.reduce((t, g) => { for (const k of ['attended', 'in_drip', 'messaged', 'paid']) t[k] += g[k]; return t; }, { attended: 0, in_drip: 0, messaged: 0, paid: 0 });
  return { enabled: true, months, programs, rows: out, totals };
}

async function findPool(q, id) {
  if (id) {
    const { data, error } = await sb.from('wa_drip_pool').select(POOL_COLS).eq('id', id).limit(1);
    if (error) throw error;
    return data || [];
  }
  const term = String(q || '').trim();
  if (!term) return [];
  const found = new Map();
  const add = (rows) => (rows || []).forEach(r => found.set(r.id, r));
  const safe = term.replace(/[%_,()]/g, ' ').trim();
  const dg = digits(term);
  if (dg && /^[\d\s+\-]+$/.test(term)) {
    const r1 = await sb.from('wa_drip_pool').select(POOL_COLS).eq('lead_id', dg).limit(15);
    if (r1.error) throw r1.error; add(r1.data);
    if (dg.length >= 6) {
      const r1b = await sb.from('wa_drip_pool').select(POOL_COLS).ilike('phone', `%${dg.slice(-10)}%`).limit(15);
      if (r1b.error) throw r1b.error; add(r1b.data);
    }
  }
  if (safe) {
    const r2 = await sb.from('wa_drip_pool').select(POOL_COLS).ilike('email', `%${safe}%`).limit(15);
    if (r2.error) throw r2.error; add(r2.data);
    const r3 = await sb.from('wa_drip_pool').select(POOL_COLS).ilike('fullname', `%${safe}%`).limit(15);
    if (r3.error) throw r3.error; add(r3.data);
  }
  return [...found.values()].slice(0, 15);
}

async function leadJourney(p) {
  const [payMap, attendedMap] = await Promise.all([loadPayments().catch(() => new Map()), loadAttended()]);
  const rows = await fetchAll(() => sb.from('wa_drip_sends').select(SEND_COLS).eq('phone', p.phone).order('sent_at', { ascending: true }));
  const sends = rows.map(toSend).sort((a, b) => a.sentMs - b.sentMs);
  const att = attendedFor(attendedMap, p);
  const pay = p.lead_id ? payMap.get(digits(p.lead_id)) : null;
  const events = [];
  if (att) events.push({ type: 'attended', t: iso(att.ms), date_only: att.dateOnly, sort: att.ms });
  events.push({ type: 'entered', t: iso(p.added_at), sort: Date.parse(p.added_at) });
  for (const s of sends) events.push({ type: 'message', step: s.step, status: s.status, error: s.error, campaign: s.campaign, sent: iso(s.sentMs), sort: s.sentMs });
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
    lead: { id: p.id, lead_id: p.lead_id, name: p.fullname, phone: p.phone, email: p.email, product: p.product, bde: p.bde_name, pool_status: p.status, current_step: p.current_step },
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
    const program = productParam(req.query.product || req.query.program);
    if (mode === 'cohorts') return res.status(200).json({ success: true, ...(await cohortsMode(month, program)) });
    if (mode === 'funnel' || mode === 'paid') {
      // month filter uses the webinar cohort card; product filter uses the drip's own product column
      let cset = null;
      if (month) { const crows = await loadCohortRows().catch(() => null); if (crows) cset = cohortLeadSet(crows, month, null); }
      if (mode === 'funnel') return res.status(200).json({ success: true, ...(await funnel(from, to, cset, program)) });
      return res.status(200).json({ success: true, ...(await paidList(from, to, cset, program)) });
    }
    if (mode === 'lead') {
      const found = await findPool(q, id);
      if (!found.length) return res.status(200).json({ success: true, matches: [] });
      if (found.length > 1) return res.status(200).json({ success: true, matches: found.map(f => ({ id: f.id, name: f.fullname, phone: f.phone, lead_id: f.lead_id, product: f.product, pool_status: f.status })) });
      return res.status(200).json({ success: true, ...(await leadJourney(found[0])) });
    }
    return res.status(400).json({ error: 'Unknown mode' });
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
}
