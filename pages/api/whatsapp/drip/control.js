import { DEFAULT_PRODUCT, stateIdFor, productParam } from '../../../../lib/productFilter';
import { wsb as sb, dripTablesReady } from '../../../../lib/waDrip';

// POST { action: 'start' | 'pause' | 'stop', product }. Only the chosen product's switch changes.
// start needs step 1 to be registered. pause keeps everyone's progress. stop = pause + clears started_at.
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    if (!(await dripTablesReady())) return res.status(400).json({ error: 'Run whatsapp_drip.sql in Supabase first.' });
    const { action } = req.body || {};
    const product = productParam(req.body?.product) || DEFAULT_PRODUCT;
    if (!['start', 'pause', 'stop'].includes(action)) return res.status(400).json({ error: "action must be 'start', 'pause', or 'stop'" });

    if (action === 'start') {
      const { count } = await sb.from('wa_drip_steps').select('id', { count: 'exact', head: true }).eq('product', product).eq('step_number', 1);
      if (!count) return res.status(400).json({ error: `Register step 1 for ${product} before starting` });
    }
    const patch = { status: action === 'start' ? 'running' : action === 'pause' ? 'paused' : 'stopped', updated_at: new Date().toISOString() };
    if (action === 'start') patch.started_at = new Date().toISOString();
    if (action === 'stop') patch.started_at = null;
    const { data, error } = await sb.from('wa_drip_state').upsert({ id: stateIdFor(product), ...patch }).select().single();
    if (error) throw error;
    return res.status(200).json({ success: true, product, state: data });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
