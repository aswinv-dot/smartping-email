import { createClient } from '@supabase/supabase-js';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  process.env.SUPABASE_KEY
);

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const { data, error } = await sb.from('email_drafts').select('*').order('updated_at', { ascending: false });
      if (error) throw error;
      // ?product=X -> only that product's drafts (a draft with no product counts as Opportunity Card)
      const product = String(req.query.product || '').trim();
      const drafts = product ? (data || []).filter(d => (d.product || 'Opportunity Card') === product) : data;
      return res.status(200).json({ drafts });
    }
    if (req.method === 'POST') {
      const { id, ...body } = req.body;
      if (id) {
        // a draft keeps the product it was created with
        const { product: _keep, ...rest } = body;
        const { error } = await sb.from('email_drafts').update({ ...rest, updated_at: new Date().toISOString() }).eq('id', id);
        if (error) throw error;
        return res.status(200).json({ success: true });
      }
      const product = String(body.product || '').trim();
      const { product: _p, ...rest } = body;
      let r = await sb.from('email_drafts').insert([product ? { ...rest, product } : rest]).select().single();
      if (r.error && product && /product/i.test(r.error.message)) {
        // the product column is not there yet: only Opportunity Card drafts may be saved without it
        if (product !== 'Opportunity Card') throw new Error('Run add_draft_product.sql in Supabase first, then save again. (' + r.error.message + ')');
        r = await sb.from('email_drafts').insert([rest]).select().single();
      }
      if (r.error) throw r.error;
      return res.status(200).json({ draft: r.data });
    }
    if (req.method === 'DELETE') {
      const { id } = req.query;
      const { error } = await sb.from('email_drafts').delete().eq('id', id);
      if (error) throw error;
      return res.status(200).json({ success: true });
    }
    res.status(405).json({ error: 'Method not allowed' });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
}
