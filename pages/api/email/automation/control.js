import { createClient } from '@supabase/supabase-js';
import { PROGRAMS, DEFAULT_PRODUCT, stateIdFor, hasProductCols, scoped } from '../../../../lib/productFilter';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  process.env.SUPABASE_KEY
);

// POST { action: 'start' | 'pause' | 'stop', product }   (product default: Opportunity Card)
// Each product has its own engine switch. This only changes the chosen product's switch.
// start:  requires at least one sequence step for that product. (Leads of a product only join the
//         pool while its engine is on, so an empty pool is fine for a product that is just starting.)
// pause:  engine stops sending but keeps everyone's step/progress as-is.
// stop:   same as pause, but also clears started_at (a later 'start' looks like a fresh run).
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const { action } = req.body;
    const product = PROGRAMS.includes(String(req.body.product || '')) ? String(req.body.product) : DEFAULT_PRODUCT;
    const stateId = stateIdFor(product);
    if (!['start', 'pause', 'stop'].includes(action)) {
      return res.status(400).json({ error: "action must be 'start', 'pause', or 'stop'" });
    }

    if (action === 'start') {
      const pc = await hasProductCols(sb);
      const { count: stepCount } = await scoped(sb.from('email_automation_sequence').select('id', { count: 'exact', head: true }), product, pc);
      if (!stepCount) return res.status(400).json({ error: `Add at least one email step for ${product} before starting` });
    }

    const patch = { status: action === 'start' ? 'running' : action === 'pause' ? 'paused' : 'stopped', updated_at: new Date().toISOString() };
    if (action === 'start') patch.started_at = new Date().toISOString();
    if (action === 'stop') patch.started_at = null;

    const { data, error } = await sb.from('email_automation_state')
      .upsert({ id: stateId, ...patch }).select().single();
    if (error) throw error;

    return res.status(200).json({ success: true, product, state: data });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
