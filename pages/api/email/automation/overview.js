import { createClient } from '@supabase/supabase-js';
import { PROGRAMS, DEFAULT_PRODUCT, stateIdFor, hasProductCols, productParam, istDayKey, digits, parseCardTime } from '../../../../lib/productFilter';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  process.env.SUPABASE_KEY
);

// Overview page (read-only; nothing is written anywhere).
//   GET ?product=<program or empty = all>&from=YYYY-MM-DD&to=YYYY-MM-DD
//
// How the date range is used (IST days):
//   - Email numbers (sent, opened, clicked, failed, the daily chart, the email table) = emails SENT in the range.
//   - Pool and conversion numbers (active/completed/removed, converted, conversion %, TAT, funnel) = leads who JOINED the drip in the range.
//   - Applies come from a Metabase card that has no dates, so they are always all-time.
// Conversion uses the same payments card and rules as /api/email/automation/conversion.
const PAYMENTS_URL = 'https://metabase.terratern.com/api/public/card/b139af14-a821-472d-8e20-32397def7818/query/json';
const DAY = 86400000;
// Smartping bills per DELIVERED email. Rate and GST come from the invoice (IN272206012611, Nov'26: 64,870 x 0.02 = 1,297.40 + 18% IGST).
const RATE_PER_DELIVERED = 0.02;
const GST_RATE = 0.18;
const LAST_INVOICE = { invoice: 'IN272206012611', period: "Nov'26", emails: 64870, rate: 0.02, amount_ex_gst: 1297.40, gst: 233.53, total: 1531.00 };
const r2 = (n) => Math.round(n * 100) / 100;

const dayNum = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  return m ? Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / DAY) : null;
};
const istDay = (iso) => (iso ? dayNum(new Date(new Date(iso).getTime() + 330 * 60000).toISOString()) : null);
const avg = (a) => (a.length ? Math.round((a.reduce((x, y) => x + y, 0) / a.length) * 10) / 10 : null);
const median = (a) => {
  if (!a.length) return null;
  const b = [...a].sort((x, y) => x - y);
  const m = Math.floor(b.length / 2);
  return b.length % 2 ? b[m] : Math.round(((b[m - 1] + b[m]) / 2) * 10) / 10;
};
const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);
const addDays = (k, n) => new Date(Date.parse(k + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const validKey = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

async function fetchAll(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

// Applies: same counts-only Metabase card the Automation page uses (Opportunity Card campaigns only).
async function fetchApplied() {
  const url = process.env.METABASE_APPLIED_URL;
  if (!url) return null;
  try {
    const r = await fetch(url, { headers: { 'Accept-Encoding': 'identity' } });
    if (!r.ok) return null;
    const rows = await r.json();
    if (!Array.isArray(rows)) return null;
    let total = 0, totalNew = 0;
    for (const row of rows) { total += Number(row.applied_overall) || 0; totalNew += Number(row.new_leads_overall) || 0; }
    return { applied: total, applied_new: totalNew };
  } catch (e) { return null; }
}

// Same reading of the payments card as the Conversions Journey page (earliest first payment per lead, any date format).
async function fetchPayments() {
  try {
    const r = await fetch(PAYMENTS_URL, { headers: { 'Accept-Encoding': 'identity' } });
    if (!r.ok) return null;
    const rows = await r.json();
    const map = new Map();
    for (const x of Array.isArray(rows) ? rows : []) {
      const id = digits(x.lead_id);
      if (!id) continue;
      const t = parseCardTime(x.first_payment_date);
      if (!t) continue;
      const cr = parseCardTime(x.lead_created_date);
      const prev = map.get(id);
      if (!prev || t.ms < prev.ms) map.set(id, { ms: t.ms, dateOnly: t.dateOnly, amount: Number(x.first_payment_amount) || 0, createdDay: cr ? dayNum(istDayKey(cr.ms)) : null });
    }
    return map;
  } catch (e) { return null; }
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  res.setHeader('Cache-Control', 'no-store');
  try {
    const prod = productParam(req.query.product);          // null = all products
    let from = validKey(req.query.from) ? String(req.query.from) : null;
    let to = validKey(req.query.to) ? String(req.query.to) : null;
    if (from && to && from > to) [from, to] = [to, from];
    const inRange = (iso) => {
      if (!from && !to) return true;
      if (!iso) return false;
      const d = istDayKey(Date.parse(iso));
      return (!from || d >= from) && (!to || d <= to);
    };
    const todayKey = istDayKey(Date.now());
    const pc = await hasProductCols(sb);

    const [poolAll, allSendRows, unsubRows, payMap, appliedAll, { data: states }, { data: seqAll }] = await Promise.all([
      fetchAll(() => sb.from('email_automation_pool').select(pc ? 'id,email,lead_id,status,added_at,removed_at,removed_reason,product' : 'id,email,lead_id,status,added_at,removed_at,removed_reason').order('id', { ascending: true })),
      fetchAll(() => sb.from('email_sends').select('email,source,automation_step,status,sent_at,delivered_at,opened_at,clicked_at').order('id', { ascending: true })),
      fetchAll(() => sb.from('email_unsubscribes').select('email').order('email', { ascending: true })),
      fetchPayments(),
      fetchApplied(),
      sb.from('email_automation_state').select('id,status,last_run_at'),
      sb.from('email_automation_sequence').select(pc ? 'step_number,draft_id,product,email_drafts(subject)' : 'step_number,draft_id,email_drafts(subject)').order('step_number', { ascending: true }),
    ]);

    const sendRows = allSendRows.filter(s => s.source === 'automation'); // drip numbers
    const sendsByEmail = new Map();
    for (const s of sendRows) { const k = String(s.email || '').toLowerCase(); if (!sendsByEmail.has(k)) sendsByEmail.set(k, []); sendsByEmail.get(k).push(s); }
    // Spend: every delivered email (drip and campaigns), by the day it was delivered.
    function spendOf(emailSet) {
      const n = allSendRows.filter(s => s.delivered_at && inRange(s.delivered_at) && (!emailSet || emailSet.has(String(s.email || '').toLowerCase()))).length;
      const ex = n * RATE_PER_DELIVERED;
      return { delivered: n, spend_ex_gst: r2(ex), gst: r2(ex * GST_RATE), total: r2(ex * (1 + GST_RATE)) };
    }
    const prodOf = (p) => (pc ? p.product : DEFAULT_PRODUCT);
    const lc = (e) => String(e || '').toLowerCase();

    // ---- statistics for one group of pool leads (a product, or everyone) ----
    function stats(poolRows) {
      const emails = new Set(poolRows.map(p => lc(p.email)));
      const sends = sendRows.filter(s => emails.has(lc(s.email)));
      const inR = sends.filter(s => inRange(s.sent_at));
      const sent = inR.filter(s => s.status === 'sent').length;
      const opened = inR.filter(s => s.opened_at).length;
      const clicked = inR.filter(s => s.clicked_at).length;
      const failed = inR.filter(s => s.status === 'failed').length;
      const delivered = inR.filter(s => s.status !== 'failed' && s.delivered_at).length;
      const uniqueLeads = new Set(inR.filter(s => s.status === 'sent').map(s => lc(s.email))).size;

      // leads who joined in the range
      const joined = poolRows.filter(p => inRange(p.added_at));
      const counts = { active: 0, completed: 0, removed: 0 };
      for (const p of joined) counts[p.status] = (counts[p.status] || 0) + 1;

      let converted = 0, revenue = 0, engagedConv = 0;
      const tat = [], toPay = [];
      if (payMap) {
        for (const p of joined) {
          const pm = p.lead_id ? payMap.get(digits(p.lead_id)) : null;
          if (!pm) continue;
          const added = istDay(p.added_at), paid = dayNum(istDayKey(pm.ms));
          if (paid != null && added != null && paid >= added) {
            converted++;
            if (pm.createdDay != null && paid - pm.createdDay >= 0) tat.push(paid - pm.createdDay);
            toPay.push(paid - added);
            revenue += pm.amount;
            // engaged = opened or clicked one of our emails before paying (a date-only payment counts to the end of that day)
            const payMs = pm.dateOnly ? pm.ms + DAY - 1000 : pm.ms;
            const rowsOf = sendsByEmail.get(lc(p.email)) || [];
            if (rowsOf.some(s => (s.opened_at && Date.parse(s.opened_at) < payMs) || (s.clicked_at && Date.parse(s.clicked_at) < payMs))) engagedConv++;
          }
        }
      }

      // funnel for the joined leads (all of their emails)
      const joinedEmails = new Set(joined.map(p => lc(p.email)));
      const byEmail = new Map();
      for (const s of sends) {
        const k = lc(s.email);
        if (!joinedEmails.has(k)) continue;
        const f = byEmail.get(k) || { emailed: false, opened: false, clicked: false };
        if (s.status !== 'failed') f.emailed = true;
        if (s.opened_at) f.opened = true;
        if (s.clicked_at) f.clicked = true;
        byEmail.set(k, f);
      }
      let emailedL = 0, openedL = 0, clickedL = 0;
      for (const f of byEmail.values()) { if (f.emailed) emailedL++; if (f.opened) openedL++; if (f.clicked) clickedL++; }

      return {
        emails, sends, inR,
        email: { sent, unique_leads: uniqueLeads, delivered, opened, clicked, failed, bounced: failed, open_rate: pct(opened, sent), click_rate: pct(clicked, sent) },
        pool: { joined: joined.length, ...counts },
        conversion: payMap ? {
          converted, rate: pct(converted, joined.length),
          engaged: engagedConv, not_engaged: converted - engagedConv,
          median_tat_days: median(tat), avg_tat_days: avg(tat),
          avg_days_entry_to_pay: avg(toPay), revenue_ex_gst: Math.round(revenue),
        } : null,
        funnel: { in_drip: joined.length, emailed: emailedL, opened: openedL, clicked: clickedL, paid: payMap ? converted : null },
      };
    }

    const stOf = new Map((states || []).map(x => [x.id, x]));
    const programs = PROGRAMS.map(p => {
      const st = stats(poolAll.filter(r => prodOf(r) === p));
      const sid = stateIdFor(p);
      const eng = stOf.get(sid);
      return {
        product: p,
        engine: eng ? eng.status : 'stopped',
        last_run_at: eng ? eng.last_run_at : null,
        steps: pc ? (seqAll || []).filter(x => x.product === p).length : (p === DEFAULT_PRODUCT ? (seqAll || []).length : 0),
        pool: st.pool, email: st.email, conversion: st.conversion,
        spend: spendOf(st.emails),
      };
    });

    // ---- the selected product (or all) ----
    const sel = prod ? poolAll.filter(r => prodOf(r) === prod) : poolAll;
    const S = stats(sel);

    // sends per day
    let dFrom, dTo, truncated = false;
    if (from && to) { dFrom = from; dTo = to; }
    else if (from) { dFrom = from; dTo = todayKey; }
    else if (to) { dFrom = addDays(to, -13); dTo = to; }
    else { dFrom = addDays(todayKey, -13); dTo = todayKey; }
    if (dayNum(dTo) - dayNum(dFrom) > 44) { dFrom = addDays(dTo, -44); truncated = true; }
    const dayMap = new Map();
    for (let d = dFrom; d <= dTo; d = addDays(d, 1)) dayMap.set(d, { day: d, sent: 0, unique_leads: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, removed: 0, removed_bounced: 0, _u: new Set() });
    for (const s of S.sends) {
      if (!s.sent_at) continue;
      const b = dayMap.get(istDayKey(Date.parse(s.sent_at)));
      if (!b) continue;
      if (s.status === 'failed') { b.bounced++; continue; }
      b.sent++; b._u.add(lc(s.email));
      if (s.delivered_at) b.delivered++;
      if (s.opened_at) b.opened++; if (s.clicked_at) b.clicked++;
    }
    for (const p of sel) {
      if (p.status !== 'removed' || !p.removed_at) continue;
      const b = dayMap.get(istDayKey(Date.parse(p.removed_at)));
      if (!b) continue;
      b.removed++; if (String(p.removed_reason || '').startsWith('bounced')) b.removed_bounced++;
    }
    for (const b of dayMap.values()) { b.unique_leads = b._u.size; delete b._u; }

    // emails ranked (one product only; step numbers repeat across products)
    let steps = null;
    if (prod) {
      const seq = (seqAll || []).filter(x => !pc || x.product === prod);
      const by = new Map();
      for (const s of S.inR) {
        if (!s.automation_step || s.status === 'failed') continue;
        const b = by.get(s.automation_step) || { sent: 0, opened: 0, clicked: 0 };
        b.sent++; if (s.opened_at) b.opened++; if (s.clicked_at) b.clicked++;
        by.set(s.automation_step, b);
      }
      const subj = new Map(seq.map(x => [x.step_number, x.email_drafts && x.email_drafts.subject]));
      steps = [...by.entries()].sort((a, b) => a[0] - b[0]).map(([n, b]) => ({
        step: n, subject: subj.get(n) || `Step ${n}`,
        sent: b.sent, open_rate: pct(b.opened, b.sent), click_rate: pct(b.clicked, b.sent),
      }));
      const ok = steps.filter(x => x.sent >= 50);
      if (ok.length >= 2) {
        const score = (x) => x.click_rate * 1000 + x.open_rate;
        const best = ok.reduce((a, b) => (score(b) > score(a) ? b : a));
        const worst = ok.reduce((a, b) => (score(b) < score(a) ? b : a));
        if (best.step !== worst.step) { best.mark = 'best'; worst.mark = 'weakest'; }
      }
    }

    const unsub = unsubRows.filter(u => S.emails.has(lc(u.email))).length;
    const sentToday = S.sends.filter(s => s.status === 'sent' && s.sent_at && istDayKey(Date.parse(s.sent_at)) === todayKey).length;
    const spend = spendOf(prod ? S.emails : null);
    const conv = S.conversion;
    spend.cost_per_conversion = conv && conv.converted > 0 ? r2(spend.spend_ex_gst / conv.converted) : null;
    spend.revenue_ex_gst = conv ? conv.revenue_ex_gst : null;
    spend.revenue_per_rupee = conv && spend.spend_ex_gst > 0 ? r2(conv.revenue_ex_gst / spend.spend_ex_gst) : null;
    spend.rate = RATE_PER_DELIVERED; spend.gst_rate = GST_RATE;
    const applied = (!prod || prod === DEFAULT_PRODUCT) ? appliedAll : null;

    return res.status(200).json({
      success: true,
      product: prod, from, to,
      email: S.email,
      pool: S.pool,
      conversion: S.conversion,
      funnel: S.funnel,
      applies: applied,
      spend,
      last_invoice: LAST_INVOICE,
      daily: { from: dFrom, to: dTo, truncated, rows: [...dayMap.values()] },
      programs,
      steps,
      health: {
        failed: S.email.failed, unsubscribed: unsub, sent_today: sentToday,
        engines_running: programs.filter(p => p.engine === 'running').length,
        engine: prod ? (programs.find(p => p.product === prod) || {}).engine : null,
        last_run_at: prod ? (programs.find(p => p.product === prod) || {}).last_run_at : (states || []).map(x => x.last_run_at).filter(Boolean).sort().pop() || null,
      },
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
