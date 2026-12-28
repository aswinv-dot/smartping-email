import { PROGRAMS, stateIdFor, productParam, istDayKey, digits, parseCardTime } from '../../../../lib/productFilter';
import { wsb as sb, moneyNum, fetchAllRows, dripTablesReady } from '../../../../lib/waDrip';

// WhatsApp Dashboard (read-only; nothing is written anywhere).
//   GET ?product=<program or empty = all>&from=YYYY-MM-DD&to=YYYY-MM-DD
// Same rules as the email Overview:
//   - Message numbers (sent, failed, the daily chart, the steps table) = messages SENT in the range.
//   - Pool and conversion numbers (active/completed/removed, converted, TAT, funnel) = leads who JOINED the drip in the range.
// Conversion uses the same payments card and rules as the Conversions Journey.
const PAYMENTS_URL = 'https://metabase.terratern.com/api/public/card/b139af14-a821-472d-8e20-32397def7818/query/json';
const DAY = 86400000;
const dayNum = (s) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || '')); return m ? Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / DAY) : null; };
const istDay = (iso) => (iso ? dayNum(new Date(new Date(iso).getTime() + 330 * 60000).toISOString()) : null);
const avg = (a) => (a.length ? Math.round((a.reduce((x, y) => x + y, 0) / a.length) * 10) / 10 : null);
const median = (a) => { if (!a.length) return null; const b = [...a].sort((x, y) => x - y); const m = Math.floor(b.length / 2); return b.length % 2 ? b[m] : Math.round(((b[m - 1] + b[m]) / 2) * 10) / 10; };
const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);
const addDays = (k, n) => new Date(Date.parse(k + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const validKey = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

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
      if (!prev || t.ms < prev.ms) map.set(id, { ms: t.ms, dateOnly: t.dateOnly, amount: moneyNum(x.first_payment_amount), createdDay: cr ? dayNum(istDayKey(cr.ms)) : null });
    }
    return map;
  } catch (e) { return null; }
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (!(await dripTablesReady())) return res.status(200).json({ ready: false });
    const prod = productParam(req.query.product); // null = all products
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

    const [poolR, sendR, optR, payMap, { data: states }, { data: stepRows }] = await Promise.all([
      fetchAllRows(() => sb.from('wa_drip_pool').select('id,phone,lead_id,status,added_at,removed_at,removed_reason,product')),
      fetchAllRows(() => sb.from('wa_drip_sends').select('id,phone,product,step_number,status,sent_at')),
      sb.from('wa_drip_optouts').select('phone'),
      fetchPayments(),
      sb.from('wa_drip_state').select('id,status,last_run_at'),
      sb.from('wa_drip_steps').select('product,step_number,campaign_name').order('step_number', { ascending: true }),
    ]);
    if (poolR.error) throw poolR.error;
    if (sendR.error) throw sendR.error;
    const poolAll = poolR.data, sendRows = sendR.data;
    const optSet = new Set((optR.data || []).map(o => o.phone));

    const sendsByPhone = new Map();
    for (const s of sendRows) { if (!sendsByPhone.has(s.phone)) sendsByPhone.set(s.phone, []); sendsByPhone.get(s.phone).push(s); }

    function stats(poolRows) {
      const phones = new Set(poolRows.map(p => p.phone));
      const sends = sendRows.filter(s => phones.has(s.phone));
      const inR = sends.filter(s => inRange(s.sent_at));
      const sent = inR.filter(s => s.status === 'sent').length;
      const failed = inR.filter(s => s.status === 'failed').length;
      const uniqueLeads = new Set(inR.filter(s => s.status === 'sent').map(s => s.phone)).size;

      const joined = poolRows.filter(p => inRange(p.added_at));
      const counts = { active: 0, completed: 0, removed: 0 };
      for (const p of joined) counts[p.status] = (counts[p.status] || 0) + 1;

      let converted = 0, revenue = 0, messagedFirst = 0;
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
            const payMs = pm.dateOnly ? pm.ms + DAY - 1000 : pm.ms; // a date-only payment counts to the end of that day
            if ((sendsByPhone.get(p.phone) || []).some(s => s.status === 'sent' && Date.parse(s.sent_at) < payMs)) messagedFirst++;
          }
        }
      }

      // funnel for the leads who joined: messaged, then each step reached
      const joinedPhones = new Set(joined.map(p => p.phone));
      const reach = { messaged: new Set(), 1: new Set(), 2: new Set(), 3: new Set() };
      for (const s of sends) {
        if (!joinedPhones.has(s.phone) || s.status !== 'sent') continue;
        reach.messaged.add(s.phone);
        if (reach[s.step_number]) reach[s.step_number].add(s.phone);
      }
      return {
        phones, sends, inR,
        wa: { sent, unique_leads: uniqueLeads, failed },
        pool: { joined: joined.length, ...counts },
        conversion: payMap ? {
          converted, rate: pct(converted, joined.length),
          messaged_first: messagedFirst, not_messaged: converted - messagedFirst,
          median_tat_days: median(tat), avg_tat_days: avg(tat),
          avg_days_entry_to_pay: avg(toPay), revenue_ex_gst: Math.round(revenue),
        } : null,
        funnel: { in_drip: joined.length, messaged: reach.messaged.size, step1: reach[1].size, step2: reach[2].size, step3: reach[3].size, paid: payMap ? converted : null },
      };
    }

    const stOf = new Map((states || []).map(x => [x.id, x]));
    const programs = PROGRAMS.map(p => {
      const st = stats(poolAll.filter(r => r.product === p));
      const eng = stOf.get(stateIdFor(p));
      return { product: p, engine: eng ? eng.status : 'stopped', last_run_at: eng ? eng.last_run_at : null,
        steps: (stepRows || []).filter(x => x.product === p).length, pool: st.pool, wa: st.wa, conversion: st.conversion };
    });

    const sel = prod ? poolAll.filter(r => r.product === prod) : poolAll;
    const S = stats(sel);

    // messages per day
    let dFrom, dTo, truncated = false;
    if (from && to) { dFrom = from; dTo = to; }
    else if (from) { dFrom = from; dTo = todayKey; }
    else if (to) { dFrom = addDays(to, -13); dTo = to; }
    else { dFrom = addDays(todayKey, -13); dTo = todayKey; }
    if (dayNum(dTo) - dayNum(dFrom) > 44) { dFrom = addDays(dTo, -44); truncated = true; }
    const dayMap = new Map();
    for (let d = dFrom; d <= dTo; d = addDays(d, 1)) dayMap.set(d, { day: d, sent: 0, unique_leads: 0, failed: 0, removed: 0, removed_paid: 0, _u: new Set() });
    for (const s of S.sends) {
      if (!s.sent_at) continue;
      const b = dayMap.get(istDayKey(Date.parse(s.sent_at)));
      if (!b) continue;
      if (s.status === 'failed') { b.failed++; continue; }
      b.sent++; b._u.add(s.phone);
    }
    for (const p of sel) {
      if (p.status !== 'removed' || !p.removed_at) continue;
      const b = dayMap.get(istDayKey(Date.parse(p.removed_at)));
      if (!b) continue;
      b.removed++; if (p.removed_reason === 'paid') b.removed_paid++;
    }
    for (const b of dayMap.values()) { b.unique_leads = b._u.size; delete b._u; }

    // steps (one product only; step numbers repeat across products)
    let steps = null;
    if (prod) {
      const names = new Map((stepRows || []).filter(x => x.product === prod).map(x => [x.step_number, x.campaign_name]));
      steps = [1, 2, 3].map(n => {
        const rows = S.inR.filter(s => s.step_number === n);
        return { step: n, campaign: names.get(n) || null, registered: names.has(n),
          sent: rows.filter(s => s.status === 'sent').length, failed: rows.filter(s => s.status === 'failed').length,
          leads: new Set(rows.filter(s => s.status === 'sent').map(s => s.phone)).size };
      });
    }

    const opted = [...optSet].filter(ph => S.phones.has(ph)).length;
    const sentToday = S.sends.filter(s => s.status === 'sent' && s.sent_at && istDayKey(Date.parse(s.sent_at)) === todayKey).length;
    const active = sel.filter(p => p.status === 'active').length;

    return res.status(200).json({
      ready: true, success: true, product: prod, from, to,
      wa: S.wa, pool: S.pool, conversion: S.conversion, funnel: S.funnel, active_now: active,
      daily: { from: dFrom, to: dTo, truncated, rows: [...dayMap.values()] },
      programs, steps,
      health: {
        failed: S.wa.failed, opted_out: opted, sent_today: sentToday,
        engines_running: programs.filter(p => p.engine === 'running').length,
        engine: prod ? (programs.find(p => p.product === prod) || {}).engine : null,
        last_run_at: prod ? (programs.find(p => p.product === prod) || {}).last_run_at : (states || []).map(x => x.last_run_at).filter(Boolean).sort().pop() || null,
      },
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
