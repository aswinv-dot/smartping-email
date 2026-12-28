import { DEFAULT_PRODUCT, productParam } from '../../../../lib/productFilter';
import { wsb as sb, MAX_STEPS, PARAM_FIELDS, dripTablesReady } from '../../../../lib/waDrip';

// GET ?product=            -> the registered steps
// POST { product, step_number, campaign_name, param_fields[], media_url?, delay_days? } -> register / update a step
// DELETE ?product=&step_number= -> un-register a step
export default async function handler(req, res) {
  try {
    if (!(await dripTablesReady())) return res.status(400).json({ error: 'Run whatsapp_drip.sql in Supabase first.' });

    if (req.method === 'GET') {
      const product = productParam(req.query.product) || DEFAULT_PRODUCT;
      const { data, error } = await sb.from('wa_drip_steps').select('*').eq('product', product).order('step_number', { ascending: true });
      if (error) throw error;
      return res.status(200).json({ product, steps: data || [] });
    }

    if (req.method === 'POST') {
      const b = req.body || {};
      const product = productParam(b.product);
      if (!product) return res.status(400).json({ error: 'Pick a product' });
      const step_number = Number(b.step_number);
      if (!Number.isInteger(step_number) || step_number < 1 || step_number > MAX_STEPS) return res.status(400).json({ error: `step_number must be 1 to ${MAX_STEPS}` });
      const campaign_name = String(b.campaign_name || '').trim();
      if (!campaign_name || campaign_name.length > 120) return res.status(400).json({ error: 'Enter the SmartPing API campaign name' });
      const param_fields = Array.isArray(b.param_fields) ? b.param_fields.map(String) : [];
      if (param_fields.length > 8 || param_fields.some(f => !PARAM_FIELDS.includes(f))) return res.status(400).json({ error: `Values must be from: ${PARAM_FIELDS.join(', ')}` });
      const media_url = String(b.media_url || '').trim();
      if (media_url && !/^https:\/\//i.test(media_url)) return res.status(400).json({ error: 'Media link must start with https://' });
      const delay_days = Math.min(30, Math.max(1, Number(b.delay_days) || 1));
      const { error } = await sb.from('wa_drip_steps').upsert(
        { product, step_number, campaign_name, param_fields, media_url: media_url || null, delay_days, updated_at: new Date().toISOString() },
        { onConflict: 'product,step_number' });
      if (error) throw error;
      return res.status(200).json({ success: true, product, step_number });
    }

    if (req.method === 'DELETE') {
      const product = productParam(req.query.product);
      const step_number = Number(req.query.step_number);
      if (!product || !step_number) return res.status(400).json({ error: 'product and step_number required' });
      const { error } = await sb.from('wa_drip_steps').delete().eq('product', product).eq('step_number', step_number);
      if (error) throw error;
      return res.status(200).json({ success: true });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
