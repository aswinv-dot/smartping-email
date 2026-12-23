import { createClient } from '@supabase/supabase-js';
import { productParam, productEmailSet } from '../../../../lib/productFilter';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  process.env.SUPABASE_KEY
);

// Reads a whole table in pages of 1000 (Supabase's per-request cap).
async function readAll(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

const IST_OFFSET_MS = 330 * 60000;
const istDate = (ms) => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);

// GET ?date=YYYY-MM-DD (an IST day; default yesterday) -> what the automation
// emailed that day, one row per step and per "added on" day (the day those
// people joined the drip). Read-only.
//   total      emails triggered (one per person per step — a retry counts once)
//   sent       left for Infobip (not a failure at send time)
//   delivered  Infobip confirmed delivery
//   failed     failed at send time, or bounced / rejected afterwards
//   removed    people in this group who are now in the removed list
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const prod = productParam(req.query?.product);
    const ps = prod ? await productEmailSet(sb, prod) : null;
    const date = String(req.query?.date || istDate(Date.now() - 86400000));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(`${date}T00:00:00+05:30`).getTime())) {
      return res.status(400).json({ error: 'date must look like 2026-12-07' });
    }
    const startMs = new Date(`${date}T00:00:00+05:30`).getTime();
    const startIso = new Date(startMs).toISOString();
    const endIso = new Date(startMs + 86400000).toISOString();

    const sends = await readAll(() => sb.from('email_sends')
      .select('id,email,status,error,sent_at,delivered_at,automation_step')
      .eq('source', 'automation').gte('sent_at', startIso).lt('sent_at', endIso)
      .order('id', { ascending: true }));
    const pool = await readAll(() => sb.from('email_automation_pool')
      .select('email,added_at,status').order('id', { ascending: true }));
    const poolBy = new Map(pool.map(p => [String(p.email || '').toLowerCase(), p]));

    // One row per person per step: the latest attempt that day (a retry after a failed send counts once).
    const latest = new Map();
    for (const s of sends) {
      if (ps && !ps.has(String(s.email || '').toLowerCase())) continue;
      const key = `${String(s.email || '').toLowerCase()}|${s.automation_step}`;
      const prev = latest.get(key);
      if (!prev || String(s.sent_at || '') >= String(prev.sent_at || '')) latest.set(key, s);
    }

    const groups = new Map();
    for (const [key, s] of latest) {
      const email = key.split('|')[0];
      const p = poolBy.get(email);
      const added = p?.added_at ? istDate(new Date(p.added_at).getTime()) : 'unknown';
      const gk = `${s.automation_step}|${added}`;
      const g = groups.get(gk) || { step: s.automation_step, added_on: added, total: 0, sent: 0, delivered: 0, failed: 0, removed: 0 };
      g.total++;
      const sendFailure = s.status === 'failed' && !s.error;      // never left (e.g. empty subject)
      if (!sendFailure) g.sent++;
      if (s.delivered_at) g.delivered++;
      if (s.status === 'failed') g.failed++;
      if (p?.status === 'removed') g.removed++;
      groups.set(gk, g);
    }

    const rows = [...groups.values()].sort((a, b) => (a.step - b.step) || String(b.added_on).localeCompare(String(a.added_on)));
    const totals = rows.reduce((t, r) => ({
      total: t.total + r.total, sent: t.sent + r.sent, delivered: t.delivered + r.delivered,
      failed: t.failed + r.failed, removed: t.removed + r.removed,
    }), { total: 0, sent: 0, delivered: 0, failed: 0, removed: 0 });

    return res.status(200).json({ date, rows, totals });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
