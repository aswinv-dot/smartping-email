import { DEFAULT_PRODUCT, productParam } from '../../../../lib/productFilter';
import { wsb as sb, fetchAllRows, dripTablesReady } from '../../../../lib/waDrip';

// GET ?product=&status=   -> the pool of one product, with counts and each lead's latest send result
// DELETE ?phone=          -> take one lead out of the drip (status removed)
export default async function handler(req, res) {
  try {
    if (!(await dripTablesReady())) return res.status(400).json({ error: 'Run whatsapp_drip.sql in Supabase first.' });

    if (req.method === 'GET') {
      const product = productParam(req.query.product) || DEFAULT_PRODUCT;
      const status = ['active', 'completed', 'removed'].includes(String(req.query.status || '')) ? String(req.query.status) : null;
      const { data: all, error } = await fetchAllRows(() => sb.from('wa_drip_pool').select('*').eq('product', product));
      if (error) throw error;
      const counts = { active: 0, completed: 0, removed: 0 };
      for (const r of all) counts[r.status] = (counts[r.status] || 0) + 1;
      const rows = status ? all.filter(r => r.status === status) : all;

      const { data: sends, error: sErr } = await fetchAllRows(() => sb.from('wa_drip_sends').select('id,phone,status,error,sent_at').eq('product', product));
      if (sErr) throw sErr;
      const latest = new Map();
      for (const s of sends) {
        const prev = latest.get(s.phone);
        if (!prev || String(s.sent_at) > String(prev.sent_at)) latest.set(s.phone, s);
      }
      const pool = rows.map(r => ({ ...r, last_send: latest.get(r.phone)?.status || null, last_error: latest.get(r.phone)?.status === 'failed' ? latest.get(r.phone).error : null }));
      return res.status(200).json({ pool, counts, total: all.length });
    }

    if (req.method === 'DELETE') {
      const phone = String(req.query.phone || '').replace(/\D/g, '');
      if (!phone) return res.status(400).json({ error: 'phone required' });
      const nowIso = new Date().toISOString();
      const { error } = await sb.from('wa_drip_pool').update({ status: 'removed', removed_reason: 'removed by hand', removed_at: nowIso, updated_at: nowIso }).eq('phone', phone);
      if (error) throw error;
      return res.status(200).json({ success: true });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
