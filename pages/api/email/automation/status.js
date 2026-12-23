import { createClient } from '@supabase/supabase-js';
import { PROGRAMS, DEFAULT_PRODUCT, stateIdFor, hasProductCols, scoped, productEmailSet } from '../../../../lib/productFilter';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  process.env.SUPABASE_KEY
);

// Supabase returns at most 1000 rows per request, so the pool is read in pages.
async function fetchAllPool(product, pc) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await scoped(sb.from('email_automation_pool').select('id,status,current_step'), product, pc)
      .order('id', { ascending: true }).range(from, from + 999);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

// One-shot GET for the automation page: engine state, sequence, pool counts for ONE product
// (?product=, default Opportunity Card), plus `engines` = the switch of every product.
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const product = PROGRAMS.includes(String(req.query.product || '')) ? String(req.query.product) : DEFAULT_PRODUCT;
    const pc = await hasProductCols(sb);
    const ps = pc ? await productEmailSet(sb, product) : null;
    const [{ data: state }, { data: sequence }, pool, sendsToday, { data: allStates }, { data: allSeq }] = await Promise.all([
      sb.from('email_automation_state').select('*').eq('id', stateIdFor(product)).maybeSingle(),
      scoped(sb.from('email_automation_sequence').select('*, email_drafts(id,subject,from_name)'), product, pc).order('step_number', { ascending: true }),
      fetchAllPool(product, pc),
      sb.from('email_sends').select('email').eq('source', 'automation').eq('status', 'sent')
        .gte('created_at', `${new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)}T00:00:00Z`).limit(5000),
      sb.from('email_automation_state').select('id,status'),
      sb.from('email_automation_sequence').select(pc ? 'product' : 'id'),
    ]);

    const counts = { active: 0, completed: 0, removed: 0 };
    const byStep = {};
    (pool || []).forEach(r => {
      counts[r.status] = (counts[r.status] || 0) + 1;
      if (r.status === 'active') byStep[r.current_step] = (byStep[r.current_step] || 0) + 1;
    });
    const sentToday = (sendsToday.data || []).filter(r => !ps || ps.has(String(r.email || '').toLowerCase())).length;

    const stOf = new Map((allStates || []).map(x => [x.id, x.status]));
    const engines = PROGRAMS.map(p => ({
      product: p,
      status: stOf.get(stateIdFor(p)) || 'stopped',
      steps: pc ? (allSeq || []).filter(x => x.product === p).length : (p === DEFAULT_PRODUCT ? (allSeq || []).length : 0),
    }));

    return res.status(200).json({
      product,
      state: state || { status: 'stopped' },
      sequence: sequence || [],
      pool_counts: counts,
      pool_by_step: byStep,
      sent_today_by_automation: sentToday,
      engines,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
