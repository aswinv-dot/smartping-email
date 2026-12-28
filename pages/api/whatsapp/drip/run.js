import { PROGRAMS, DEFAULT_PRODUCT, stateIdFor, productParam } from '../../../../lib/productFilter';
import {
  wsb as sb, MAX_STEPS, MAX_PER_TICK, SEND_START_HOUR, SEND_END_HOUR, IST_OFFSET_MS,
  istDayNumber, istHour, istDateKey, cleanBde, normalizePhone, sendSmartPing, fetchAllRows, dripTablesReady,
} from '../../../../lib/waDrip';

// Same Metabase card the email drip reads (webinar attendees) and the same payments card.
const METABASE_LEADS_URL = 'https://metabase.terratern.com/api/public/card/d14792bd-69e5-4d64-b693-1f70153724d0/query/json';
const METABASE_PAYMENTS_URL = 'https://metabase.terratern.com/api/public/card/b139af14-a821-472d-8e20-32397def7818/query/json';

// Like the email drip: attendees of today and yesterday (IST) enter the pool; nobody enters twice (unique mobile).
const ENTRY_DAYS = 2;

// ---------------------------------------------------------------------------
// SYNC — read the card, add new leads (only for products whose engine is running).
// ---------------------------------------------------------------------------
async function readCard() {
  const res = await fetch(METABASE_LEADS_URL, { headers: { 'Accept-Encoding': 'identity' } });
  const rows = await res.json();
  if (!Array.isArray(rows)) throw new Error('Metabase returned an unexpected response');
  const attended = rows.filter(r => String(r.webinar_attended || '').trim().toLowerCase() === 'yes');
  const cands = attended.map(r => ({
    phoneRaw: r.mobile,
    phone: normalizePhone(r.mobile),
    fullname: r.fullname || r.name || '',
    email: String(r.email || '').toLowerCase().trim(),
    lead_id: r.lead_id != null ? String(r.lead_id) : null,
    lastAttended: istDateKey(r.last_attended_date || r.webinar_time_ist),
    bde: cleanBde(r.bde),
    product: Object.prototype.hasOwnProperty.call(r, 'product')
      ? (PROGRAMS.includes(String(r.product || '').trim()) ? String(r.product).trim() : null)
      : DEFAULT_PRODUCT,
  })).filter(c => c.product);
  return cands;
}

async function syncPool(dryRun, isOn) {
  const cands = await readCard();
  const entryDates = new Set();
  for (let i = 0; i < ENTRY_DAYS; i++) entryDates.add(new Date(Date.now() + IST_OFFSET_MS - i * 86400000).toISOString().slice(0, 10));
  const inWindow = cands.filter(c => entryDates.has(c.lastAttended));
  const skippedOff = {};
  for (const c of inWindow) if (!isOn(c.product)) skippedOff[c.product] = (skippedOff[c.product] || 0) + 1;
  const entrants = inWindow.filter(c => isOn(c.product));

  const { data: optouts } = await sb.from('wa_drip_optouts').select('phone');
  const optSet = new Set((optouts || []).map(o => o.phone));
  const { data: existing, error: exErr } = await fetchAllRows(() => sb.from('wa_drip_pool').select('id,phone'));
  if (exErr) throw exErr;
  const have = new Set((existing || []).map(e => e.phone));

  // One row per mobile; the first row on the card wins.
  const byPhone = new Map();
  let invalid = 0;
  for (const c of entrants) {
    if (!c.phone) { invalid++; continue; }
    if (optSet.has(c.phone) || have.has(c.phone) || byPhone.has(c.phone)) continue;
    byPhone.set(c.phone, c);
  }
  const fresh = [...byPhone.values()];
  const sample = fresh.slice(0, 10).map(c => ({ fullname: c.fullname, product: c.product }));
  if (dryRun) return { matched: entrants.length, would_add: fresh.length, invalid_mobile: invalid, sample, skipped_engine_off: skippedOff };

  const rows = fresh.map(c => ({ phone: c.phone, product: c.product, fullname: c.fullname, email: c.email, lead_id: c.lead_id, bde_name: c.bde, status: 'active' }));
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await sb.from('wa_drip_pool').upsert(rows.slice(i, i + 500), { onConflict: 'phone', ignoreDuplicates: true });
    if (error) throw error;
  }

  // Refresh the BDE name / lead id of leads already in the pool (same as the email drip).
  const byPhoneAll = new Map(cands.filter(c => c.phone).map(c => [c.phone, c]));
  const { data: pool } = await fetchAllRows(() => sb.from('wa_drip_pool').select('id,phone,lead_id,bde_name').eq('status', 'active'));
  let refreshed = 0;
  for (const p of pool || []) {
    const c = byPhoneAll.get(p.phone);
    if (!c) continue;
    if ((p.bde_name || null) !== (c.bde || null) || (!p.lead_id && c.lead_id)) {
      await sb.from('wa_drip_pool').update({ bde_name: c.bde || null, lead_id: p.lead_id || c.lead_id, updated_at: new Date().toISOString() }).eq('id', p.id);
      refreshed++;
    }
  }
  return { matched: entrants.length, added: rows.length, invalid_mobile: invalid, refreshed, skipped_engine_off: skippedOff };
}

// ---------------------------------------------------------------------------
// Paid leads leave the drip (same payments card as email). Fail-safe: a card error removes nobody.
// ---------------------------------------------------------------------------
async function autoRemovePaid() {
  try {
    const r = await fetch(METABASE_PAYMENTS_URL, { headers: { 'Accept-Encoding': 'identity' } });
    if (!r.ok) throw new Error(`Payments card HTTP ${r.status}`);
    const rows = await r.json();
    if (!Array.isArray(rows)) throw new Error('Payments card returned an unexpected response');
    const paid = new Set(rows.filter(x => x.lead_id != null).map(x => String(x.lead_id).replace(/\D/g, '')).filter(Boolean));
    if (!paid.size) return { removed: 0 };
    const { data: active, error } = await fetchAllRows(() => sb.from('wa_drip_pool').select('id,lead_id').eq('status', 'active'));
    if (error) throw error;
    const ids = (active || []).filter(p => p.lead_id && paid.has(String(p.lead_id).replace(/\D/g, ''))).map(p => p.id);
    const nowIso = new Date().toISOString();
    for (let i = 0; i < ids.length; i += 100) {
      const { error: uErr } = await sb.from('wa_drip_pool').update({ status: 'removed', removed_reason: 'paid', removed_at: nowIso, updated_at: nowIso }).in('id', ids.slice(i, i + 100));
      if (uErr) throw uErr;
    }
    return { removed: ids.length };
  } catch (e) {
    return { removed: 0, skipped: String(e.message || e).slice(0, 120) };
  }
}

// ---------------------------------------------------------------------------
// Who is due. Pure (no writes), so the real run and the check always agree.
//  - step 1: due at once. Later steps: due once the IST-day gap >= the previous step's delay.
//  - a step that is not registered is never skipped: the lead waits at that step.
// ---------------------------------------------------------------------------
function computeDue(pool, steps, optSet, now) {
  const due = [], toComplete = [], toRemove = [];
  let waiting = 0;
  for (const contact of pool) {
    if (optSet.has(contact.phone)) { toRemove.push(contact.id); continue; }
    const nextNum = contact.current_step + 1;
    if (nextNum > MAX_STEPS) { toComplete.push(contact.id); continue; }
    const step = steps.find(s => s.step_number === nextNum);
    if (!step) { waiting++; continue; }
    if (contact.current_step === 0) { due.push({ contact, step }); continue; }
    const prev = steps.find(s => s.step_number === contact.current_step);
    const delayDays = prev?.delay_days || 1;
    const daysSince = istDayNumber(now) - istDayNumber(new Date(contact.last_sent_at).getTime());
    if (daysSince >= delayDays) due.push({ contact, step });
  }
  return { due, toComplete, toRemove, waiting };
}

async function runProduct({ product, optSet, cap }) {
  const { data: steps, error: sErr } = await sb.from('wa_drip_steps').select('*').eq('product', product).order('step_number', { ascending: true });
  if (sErr) throw sErr;
  if (!(steps || []).some(s => s.step_number === 1)) return { skipped: 'step 1 is not registered', due: 0, sent: 0, failed: 0, completed: 0, removed: 0, waiting: 0 };

  const { data: pool, error: pErr } = await fetchAllRows(() => sb.from('wa_drip_pool').select('*').eq('status', 'active').eq('product', product));
  if (pErr) throw pErr;
  const { due, toComplete, toRemove, waiting } = computeDue(pool || [], steps, optSet, Date.now());

  const nowIso = () => new Date().toISOString();
  await Promise.all([
    toComplete.length ? sb.from('wa_drip_pool').update({ status: 'completed', updated_at: nowIso() }).in('id', toComplete) : null,
    toRemove.length ? sb.from('wa_drip_pool').update({ status: 'removed', removed_reason: 'opted out', removed_at: nowIso(), updated_at: nowIso() }).in('id', toRemove) : null,
  ]);

  // Oldest-waiting first, so new leads never starve older ones.
  due.sort((a, b) => new Date(a.contact.last_sent_at || a.contact.added_at) - new Date(b.contact.last_sent_at || b.contact.added_at));

  let sent = 0, failed = 0;
  const CHUNK = 10;
  for (let i = 0; i < due.length && cap.remaining > 0; i += CHUNK) {
    const chunk = due.slice(i, i + CHUNK).slice(0, cap.remaining);
    await Promise.all(chunk.map(async ({ contact, step }) => {
      const base = { phone: contact.phone, product, lead_id: contact.lead_id, step_number: step.step_number, campaign_name: step.campaign_name };
      try {
        await sendSmartPing({ campaignName: step.campaign_name, phone: contact.phone, lead: contact, fields: step.param_fields, mediaUrl: step.media_url });
        await sb.from('wa_drip_sends').insert({ ...base, status: 'sent' });
        await sb.from('wa_drip_pool').update({ current_step: step.step_number, last_sent_at: nowIso(), updated_at: nowIso() }).eq('id', contact.id);
        sent++;
      } catch (e) {
        console.error(`wa drip send failed for ${contact.phone}:`, e.message);
        await sb.from('wa_drip_sends').insert({ ...base, status: 'failed', error: String(e.message || e).slice(0, 300) });
        failed++;
      }
    }));
    cap.remaining -= chunk.length;
  }
  return { due: due.length, sent, failed, completed: toComplete.length, removed: toRemove.length, waiting };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    if (!(await dripTablesReady())) return res.status(400).json({ error: 'Run whatsapp_drip.sql in Supabase first.' });
    const phase = req.body?.phase || 'both';
    const only = req.body?.product ? productParam(req.body.product) : null;
    const { data: stRows } = await sb.from('wa_drip_state').select('*');
    const states = new Map((stRows || []).map(r => [r.id, r]));
    const isOn = (product) => states.get(stateIdFor(product))?.status === 'running';
    const isOnHere = (product) => (only ? product === only : true) && isOn(product);

    const hour = istHour(Date.now());
    const inWindow = hour >= SEND_START_HOUR && hour < SEND_END_HOUR;

    // CHECK: read-only, for one product, any time of day.
    if (phase === 'check') {
      const product = only || DEFAULT_PRODUCT;
      const syncCheck = await syncPool(true, isOn);
      const { data: steps } = await sb.from('wa_drip_steps').select('step_number,delay_days,campaign_name').eq('product', product).order('step_number', { ascending: true });
      const { data: pool, error } = await fetchAllRows(() => sb.from('wa_drip_pool').select('*').eq('status', 'active').eq('product', product));
      if (error) throw error;
      const { data: optouts } = await sb.from('wa_drip_optouts').select('phone');
      const { due, waiting } = computeDue(pool || [], steps || [], new Set((optouts || []).map(o => o.phone)), Date.now());
      const istToday = new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);
      const startIso = new Date(`${istToday}T00:00:00+05:30`).toISOString();
      const cnt = (status) => sb.from('wa_drip_sends').select('id', { count: 'exact', head: true }).eq('product', product).eq('status', status).gte('sent_at', startIso);
      const [{ count: sentToday }, { count: failedToday }] = await Promise.all([cnt('sent'), cnt('failed')]);
      return res.status(200).json({
        success: true, phase, product,
        engine: states.get(stateIdFor(product))?.status || 'stopped',
        in_send_window: inWindow,
        new_leads: syncCheck.would_add, matched_today: syncCheck.matched, invalid_mobile: syncCheck.invalid_mobile,
        skipped_engine_off: syncCheck.skipped_engine_off,
        due_existing: due.length, waiting_for_step: waiting,
        has_step1: (steps || []).some(s => s.step_number === 1),
        sent_today: sentToday || 0, failed_today: failedToday || 0,
        last_run_at: states.get(stateIdFor(product))?.last_run_at || null,
      });
    }

    let sync = null;
    if (phase === 'sync' || phase === 'both') {
      sync = await syncPool(false, isOnHere);
      for (const p of PROGRAMS.filter(isOnHere)) {
        await sb.from('wa_drip_state').update({ last_sync_at: new Date().toISOString(), last_sync_matched: sync.matched, last_sync_added: sync.added, updated_at: new Date().toISOString() }).eq('id', stateIdFor(p));
      }
    }
    if (phase === 'sync') return res.status(200).json({ success: true, phase, sync });

    const runnable = PROGRAMS.filter(isOnHere);
    if (!runnable.length) return res.status(200).json({ success: true, skipped: true, reason: only ? `${only} engine is not running` : 'no WhatsApp engine is running', phase, sync });
    if (!inWindow) return res.status(200).json({ success: true, skipped: true, reason: `Outside the send window (${SEND_START_HOUR}:00 to ${SEND_END_HOUR}:00 IST). Nothing was sent.`, phase, sync });

    const paidRemoved = await autoRemovePaid();
    const { data: optouts } = await sb.from('wa_drip_optouts').select('phone');
    const optSet = new Set((optouts || []).map(o => o.phone));

    const total = { due: 0, sent: 0, failed: 0, completed: 0, removed: 0, waiting: 0 };
    const byProduct = [];
    let anyCapped = false;
    for (const product of runnable) {
      const cap = { remaining: MAX_PER_TICK };
      const r = await runProduct({ product, optSet, cap });
      for (const k of Object.keys(total)) total[k] += r[k] || 0;
      if (cap.remaining <= 0 && (r.due || 0) > (r.sent || 0) + (r.failed || 0)) anyCapped = true;
      byProduct.push({ product, ...r });
      await sb.from('wa_drip_state').update({ last_run_at: new Date().toISOString() }).eq('id', stateIdFor(product));
    }
    return res.status(200).json({ success: true, phase, sync, ...total, paid_removed: paidRemoved.removed, paid_removed_skipped: paidRemoved.skipped || null, capped: anyCapped, by_product: byProduct });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
