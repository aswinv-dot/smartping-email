// Product (program) filter shared by the dashboard APIs.
// A lead's product comes from the cohort card (Metabase, link in the env var
// METABASE_COHORT_URL): one row per lead x program x month of webinar attended.
// If the card is not connected, or cannot be read, nothing is filtered —
// every function here fails safe (returns null) and never throws to the caller.
export const PROGRAMS = ['Opportunity Card', 'Nurses & Physiotherapists', 'Canada PR', 'Australia PR'];
export const DEFAULT_PRODUCT = 'Opportunity Card';
// Each product has its own engine switch (a row in email_automation_state).
// 'default' is the original switch, now the Opportunity Card engine.
export const STATE_IDS = { 'Opportunity Card': 'default', 'Nurses & Physiotherapists': 'nurses', 'Canada PR': 'canada', 'Australia PR': 'australia' };
export const stateIdFor = (product) => STATE_IDS[product] || null;

// True once product_engines.sql has been run (the `product` columns exist). Until
// then every API behaves as the single Opportunity Card drip did before.
let colCache = { at: 0, val: null };
export const resetProductColsCache = () => { colCache = { at: 0, val: null }; };
export async function hasProductCols(sb) {
  if (colCache.val !== null && Date.now() - colCache.at < 60000) return colCache.val;
  let val = false;
  try {
    const { error } = await sb.from('email_automation_sequence').select('product').limit(1);
    val = !error;
  } catch (e) { val = false; }
  colCache = { at: Date.now(), val };
  return val;
}
// Restrict a query to one product (only when the columns exist).
export const scoped = (q, product, on) => (on && product ? q.eq('product', product) : q);
const IST_MS = 330 * 60000;
const DAY_MS = 86400000;

export const digits = (v) => String(v == null ? '' : v).replace(/\D/g, '');
export const istDayKey = (ms) => new Date(ms + IST_MS).toISOString().slice(0, 10);
export const dayStartMs = (key) => Date.parse(`${key}T00:00:00+05:30`);
export { DAY_MS };

// Metabase times arrive as ISO with offset, naive "YYYY-MM-DD HH:MM[:SS]" (read as IST),
// date-only, or "November 22, 2026, 6:18 PM". Returns { ms, dateOnly } or null.
export function parseCardTime(v) {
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

let cohortCache = { at: 0, rows: null };

// Cohort rows: [{ id (lead id digits), program, month, attKey, paid }], or null if the card is not connected.
export async function loadCohortRows() {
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

export const productParam = (v) => (PROGRAMS.includes(String(v || '')) ? String(v) : null);

export async function productConnected(sb) {
  try { if (sb && await hasProductCols(sb)) return true; } catch (e) {}
  try { return !!(await loadCohortRows()); } catch (e) { return false; }
}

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

// Lowercase emails of the drip leads in this product. Uses the pool's own `product`
// column; if that column is not there yet, falls back to the cohort card.
// Returns null when no product is chosen or neither source is available (= do not filter).
export async function productEmailSet(sb, program) {
  if (!program) return null;
  try {
    if (await hasProductCols(sb)) {
      const pool = await readAll(() => sb.from('email_automation_pool').select('email,product').order('id', { ascending: true }));
      const out = new Set();
      for (const p of pool) if (p.product === program) out.add(String(p.email || '').toLowerCase());
      return out;
    }
    const rows = await loadCohortRows();
    if (!rows) return null;
    const ids = new Set(rows.filter(r => r.program === program).map(r => r.id));
    const pool = await readAll(() => sb.from('email_automation_pool').select('email,lead_id').order('id', { ascending: true }));
    const out = new Set();
    for (const p of pool) if (p.lead_id && ids.has(digits(p.lead_id))) out.add(String(p.email || '').toLowerCase());
    return out;
  } catch (e) {
    console.log(`[product filter] skipped: ${e.message}`);
    return null;
  }
}

// Lead ids (digits) of the drip leads in a product, from the pool's product column. Null if unavailable.
export async function productLeadIds(sb, program) {
  if (!program) return null;
  try {
    if (!(await hasProductCols(sb))) return null;
    const pool = await readAll(() => sb.from('email_automation_pool').select('lead_id,product').order('id', { ascending: true }));
    const out = new Set();
    for (const p of pool) if (p.product === program && p.lead_id) out.add(digits(p.lead_id));
    return out;
  } catch (e) { return null; }
}
