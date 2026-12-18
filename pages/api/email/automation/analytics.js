import { createClient } from '@supabase/supabase-js';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  process.env.SUPABASE_KEY
);

// Per-step breakdown of automation performance: for every step in the
// current sequence, how many emails went out on that step, and of those
// how many were delivered / opened / clicked / failed. Purely a read of
// email_sends (source='automation'), grouped by automation_step.
//
//  - sent      = every automation email handed to Infobip for that step
//  - delivered = rows with delivered_at (stamped by webhook-infobip.js)
//  - failed    = rows the webhook marked failed (REJECTED / UNDELIVERABLE)
//  - opened / clicked = rows with opened_at / clicked_at
// Applied counts per drip campaign, from a counts-only Metabase card.
// Set METABASE_APPLIED_URL in Vercel. Cached 60s. Returns null if unavailable.
let appliedCache = { at: 0, val: null };
async function fetchApplied() {
  const url = process.env.METABASE_APPLIED_URL;
  if (!url) return null;
  if (appliedCache.val && Date.now() - appliedCache.at < 60000) return appliedCache.val;
  try {
    const r = await fetch(url, { headers: { 'Accept-Encoding': 'identity' } });
    if (!r.ok) return appliedCache.val;
    const rows = await r.json();
    if (!Array.isArray(rows)) return appliedCache.val;
    const byStep = new Map();
    let total = 0, totalNew = 0;
    for (const row of rows) {
      const app = Number(row.applied_overall) || 0;
      const nw = Number(row.new_leads_overall) || 0;
      total += app; totalNew += nw;
      const m = String(row.latest_utm_campaign || '').match(/DripMarketing_?(\d+)/i);
      if (!m) continue;
      const k = parseInt(m[1], 10);
      const cur = byStep.get(k) || { applied: 0, applied_new: 0 };
      cur.applied += app; cur.applied_new += nw;
      byStep.set(k, cur);
    }
    appliedCache = { at: Date.now(), val: { byStep, total, totalNew } };
    return appliedCache.val;
  } catch (e) {
    return appliedCache.val;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const { data: sequence, error: seqErr } = await sb
      .from('email_automation_sequence')
      .select('step_number, delay_days, email_drafts(subject)')
      .order('step_number', { ascending: true });
    if (seqErr) throw seqErr;

    // Paginate with a stable order so no row is skipped or repeated between pages.
    let sends = [];
    let from = 0;
    const PAGE = 1000;
    for (;;) {
      const { data, error } = await sb
        .from('email_sends')
        .select('automation_step, status, delivered_at, opened_at, clicked_at')
        .eq('source', 'automation')
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) throw error;
      sends = sends.concat(data || []);
      if (!data || data.length < PAGE) break;
      from += PAGE;
    }

    const blank = () => ({ sent: 0, failed: 0, delivered: 0, opened: 0, clicked: 0 });
    const byStep = new Map();
    for (const s of sends) {
      const step = s.automation_step;
      if (!step) continue;
      if (!byStep.has(step)) byStep.set(step, blank());
      const bucket = byStep.get(step);
      bucket.sent++;
      if (s.status === 'failed') bucket.failed++;
      if (s.delivered_at) bucket.delivered++;
      if (s.opened_at) bucket.opened++;
      if (s.clicked_at) bucket.clicked++;
    }

    const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);
    const shape = (step_number, subject, delay_days, b) => ({
      step_number, subject, delay_days,
      sent: b.sent, failed: b.failed, delivered: b.delivered, opened: b.opened, clicked: b.clicked,
      delivered_rate: pct(b.delivered, b.sent),
      open_rate: pct(b.opened, b.sent),
      click_rate: pct(b.clicked, b.sent),
    });

    const steps = (sequence || []).map(seq => {
      const b = byStep.get(seq.step_number) || blank();
      byStep.delete(seq.step_number);
      return shape(seq.step_number, seq.email_drafts?.subject || `Step ${seq.step_number}`, seq.delay_days, b);
    });

    // Step numbers left over belonged to a sequence step that's since been
    // edited/removed — still show them so the numbers aren't silently dropped.
    for (const [stepNum, b] of byStep.entries()) {
      steps.push(shape(stepNum, `Step ${stepNum} (no longer in sequence)`, null, b));
    }
    steps.sort((a, b) => a.step_number - b.step_number);

    const applied = await fetchApplied();
    const appliedTotals = applied
      ? { applied: applied.total, applied_new: applied.totalNew }
      : { applied: null, applied_new: null };
    if (applied) {
      for (const s of steps) {
        const v = applied.byStep.get(s.step_number) || { applied: 0, applied_new: 0 };
        s.applied = v.applied;
        s.applied_new = v.applied_new;
        s.applied_rate = pct(v.applied, s.sent);
      }
    }

    const totals = steps.reduce((acc, s) => ({
      sent: acc.sent + s.sent,
      failed: acc.failed + s.failed,
      delivered: acc.delivered + s.delivered,
      opened: acc.opened + s.opened,
      clicked: acc.clicked + s.clicked,
    }), blank());

    return res.status(200).json({
      success: true,
      steps,
      totals: {
        ...totals,
        delivered_rate: pct(totals.delivered, totals.sent),
        applied: appliedTotals.applied,
        applied_new: appliedTotals.applied_new,
        applied_rate: appliedTotals.applied == null ? null : pct(appliedTotals.applied, totals.sent),
        open_rate: pct(totals.opened, totals.sent),
        click_rate: pct(totals.clicked, totals.sent),
      },
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
