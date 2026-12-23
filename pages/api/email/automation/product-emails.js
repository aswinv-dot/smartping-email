import { createClient } from '@supabase/supabase-js';
import { productParam, productEmailSet, stateIdFor, hasProductCols, scoped } from '../../../../lib/productFilter';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  process.env.SUPABASE_KEY
);

// GET ?product= -> { product, live, engine, steps, emails: [lowercase emails in that product's pool] }
// Used by the Email x SmartPing pages to filter their numbers by product, and to say "Campaign not live".
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  res.setHeader('Cache-Control', 'no-store');
  try {
    const product = productParam(req.query.product);
    if (!product) return res.status(200).json({ product: null, live: true, emails: null });
    const pc = await hasProductCols(sb);
    const [set, { data: st }, { count }] = await Promise.all([
      productEmailSet(sb, product),
      sb.from('email_automation_state').select('status').eq('id', stateIdFor(product)).maybeSingle(),
      scoped(sb.from('email_automation_sequence').select('id', { count: 'exact', head: true }), product, pc),
    ]);
    const engine = (st && st.status) || 'stopped';
    return res.status(200).json({
      product, engine, steps: count || 0,
      live: engine === 'running' && (count || 0) > 0,
      emails: set ? [...set] : null,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
