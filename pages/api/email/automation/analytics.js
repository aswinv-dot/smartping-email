import { createClient } from '@supabase/supabase-js';
import { productParam, productEmailSet, hasProductCols, scoped } from '../../../../lib/productFilter';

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
    const byVer = new Map();
    let total = 0, totalNew = 0;
    for (const row of rows) {
      const app = Number(row.applied_overall) || 0;
      const nw = Number(row.new_leads_overall) || 0;
      total += app; totalNew += nw;
      const m = String(row.latest_utm_campaign || '').match(/DripMarketing_?(\d+)(?:_(\d+))?/i);
      if (!m) continue;
      const k = parseInt(m[1], 10);
      const ver = m[2] ? parseInt(m[2], 10) : 0;
      const cur = byStep.get(k) || { applied: 0, applied_new: 0 };
      cur.applied += app; cur.applied_new += nw;
      byStep.set(k, cur);
      const vk = `${k}.${ver}`;
      const cv = byVer.get(vk) || { applied: 0, applied_new: 0 };
      cv.applied += app; cv.applied_new += nw;
      byVer.set(vk, cv);
    }
    appliedCache = { at: Date.now(), val: { byStep, byVer, total, totalNew } };
    return appliedCache.val;
  } catch (e) {
    return appliedCache.val;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const prod = productParam(req.query?.product);
    const ps = prod ? await productEmailSet(sb, prod) : null; // null = no product chosen / not connected = no filter
    // Only the chosen product's steps (each product has its own step 1, 2, 3 ...). "All products" = no filter.
    const pc = await hasProductCols(sb);
    const { data: sequence, error: seqErr } = await scoped(sb
      .from('email_automation_sequence')
      .select('step_number, draft_id, delay_days, email_drafts(subject)'), prod, pc)
      .order('step_number', { ascending: true });
    if (seqErr) throw seqErr;

    // Paginate with a stable order so no row is skipped or repeated between pages.
    let sends = [];
    let from = 0;
    const PAGE = 1000;
    for (;;) {
      const { data, error } = await sb
        .from('email_sends')
        .select('email, automation_step, draft_id, status, delivered_at, opened_at, clicked_at')
        .eq('source', 'automation')
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) throw error;
      sends = sends.concat(data || []);
      if (!data || data.length < PAGE) break;
      from += PAGE;
    }

    // Template versions (2.0, 2.1 ...). If the table is not there yet, fall back to one row per step.
    let versions = [];
    try {
      const { data: vdata, error: verr } = await sb.from('email_step_versions')
        .select('step_number, draft_id, version_label, version_number');
      if (!verr && Array.isArray(vdata)) versions = vdata;
    } catch (e) {}
    const useVer = versions.length > 0;
    const verByDraft = new Map(versions.map(v => [String(v.draft_id), v]));

    const blank = () => ({ sent: 0, failed: 0, delivered: 0, opened: 0, clicked: 0 });
    const buckets = new Map(); // one per step, or one per (step, template) when versions exist
    const getBucket = (step, draftId) => {
      const did = useVer && draftId != null ? String(draftId) : null;
      const key = useVer ? `${step}|${did || ''}` : String(step);
      if (!buckets.has(key)) buckets.set(key, { step, draft_id: did, b: blank() });
      return buckets.get(key);
    };
    for (const s of sends) {
      const step = s.automation_step;
      if (!step) continue;
      if (ps && !ps.has(String(s.email || '').toLowerCase())) continue;
      const bucket = getBucket(step, s.draft_id).b;
      bucket.sent++;
      if (s.status === 'failed') bucket.failed++;
      if (s.delivered_at) bucket.delivered++;
      if (s.opened_at) bucket.opened++;
      if (s.clicked_at) bucket.clicked++;
    }
    // Every step's live template shows up, even with no sends yet.
    for (const seq of sequence || []) getBucket(seq.step_number, seq.draft_id);

    const subjById = new Map();
    if (useVer) {
      const ids = [...new Set([...buckets.values()].map(x => x.draft_id).filter(Boolean))];
      if (ids.length) {
        const { data: dr } = await sb.from('email_drafts').select('id, subject').in('id', ids);
        for (const d of dr || []) subjById.set(String(d.id), d.subject);
      }
    }
    const seqByStep = new Map((sequence || []).map(s => [s.step_number, s]));

    const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);
    const shape = (step_number, subject, delay_days, b) => ({
      step_number, subject, delay_days,
      sent: b.sent, failed: b.failed, delivered: b.delivered, opened: b.opened, clicked: b.clicked,
      delivered_rate: pct(b.delivered, b.sent),
      open_rate: pct(b.opened, b.sent),
      click_rate: pct(b.clicked, b.sent),
    });

    const steps = [];
    for (const x of buckets.values()) {
      const seq = seqByStep.get(x.step);
      let label = null, order = -1, subject = seq?.email_drafts?.subject || null;
      if (useVer && x.draft_id) {
        const v = verByDraft.get(x.draft_id);
        if (v && Number(v.step_number) === Number(x.step)) { label = v.version_label; order = v.version_number; }
        subject = subjById.get(x.draft_id) || subject;
      }
      // A step that has since been removed from the sequence is still shown so the numbers aren't dropped.
      if (!seq) subject = `Step ${x.step} (no longer in sequence)`;
      else if (!subject) subject = `Step ${x.step}`;
      const row = shape(x.step, subject, seq ? seq.delay_days : null, x.b);
      row.version_label = label;
      row._order = order;
      steps.push(row);
    }
    steps.sort((a, b) => a.step_number - b.step_number || a._order - b._order);
    steps.forEach(s => { delete s._order; });

    // The Applied card counts applications from the Opportunity Card drip campaigns only, so it fits
    // "All products" and "Opportunity Card". For the other products there is no applied card yet: n/a.
    const applied = (!prod || prod === 'Opportunity Card') ? await fetchApplied() : null;
    const appliedTotals = applied
      ? { applied: applied.total, applied_new: applied.totalNew }
      : { applied: null, applied_new: null };
    if (applied) {
      for (const s of steps) {
        let v;
        if (!useVer) v = applied.byStep.get(s.step_number) || { applied: 0, applied_new: 0 };
        else if (s.version_label) v = applied.byVer.get(s.version_label) || { applied: 0, applied_new: 0 };
        else continue; // older, unlabelled template: can't tell its applications apart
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
