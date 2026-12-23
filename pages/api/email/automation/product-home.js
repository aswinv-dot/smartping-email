import { createClient } from '@supabase/supabase-js';
import { productParam, productEmailSet, stateIdFor, hasProductCols, scoped } from '../../../../lib/productFilter';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  process.env.SUPABASE_KEY
);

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

// GET ?product= -> the Home page's numbers for ONE product (drip leads and their emails only).
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  res.setHeader('Cache-Control', 'no-store');
  try {
    const product = productParam(req.query.product);
    if (!product) return res.status(400).json({ error: 'product required' });
    const pc = await hasProductCols(sb);
    const set = await productEmailSet(sb, product);
    const has = (e) => !set || set.has(String(e || '').toLowerCase());

    const pool = await readAll(() => scoped(sb.from('email_automation_pool').select('id,status'), product, pc).order('id', { ascending: true }));
    const sends = await readAll(() => sb.from('email_sends').select('id,email,status,sent_at,opened_at,clicked_at').order('id', { ascending: true }));
    const mine = sends.filter(s => has(s.email));
    const todayIST = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const startIso = new Date(`${todayIST}T00:00:00+05:30`).toISOString();
    const unsubs = await readAll(() => sb.from('email_unsubscribes').select('email').order('email', { ascending: true }));
    const { data: st } = await sb.from('email_automation_state').select('status,last_run_at').eq('id', stateIdFor(product)).maybeSingle();

    return res.status(200).json({
      product,
      contacts: set ? set.size : null,
      pool_total: pool.length,
      pool_active: pool.filter(p => p.status === 'active').length,
      pool_done: pool.filter(p => p.status === 'completed').length,
      sent_total: mine.filter(s => s.status === 'sent').length,
      sent_today: mine.filter(s => s.status === 'sent' && s.sent_at >= startIso).length,
      opened: mine.filter(s => s.opened_at).length,
      clicked: mine.filter(s => s.clicked_at).length,
      failed: mine.filter(s => s.status === 'failed').length,
      unsub: unsubs.filter(u => has(u.email)).length,
      engine: st ? st.status : 'stopped',
      last_run_at: st ? st.last_run_at : null,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
