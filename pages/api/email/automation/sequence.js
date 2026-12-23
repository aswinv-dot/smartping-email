import { createClient } from '@supabase/supabase-js';
import { PROGRAMS, DEFAULT_PRODUCT, hasProductCols, scoped } from '../../../../lib/productFilter';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  process.env.SUPABASE_KEY
);

const pickProduct = (v) => (PROGRAMS.includes(String(v || '')) ? String(v) : DEFAULT_PRODUCT);

// GET  ?product= -> ordered list of that product's steps, drafts joined in (default: Opportunity Card)
// POST -> replace that product's whole sequence: { product, steps: [{ draft_id, delay_days }, ...] }
//         (order in the array = step order). Other products' steps are never touched.
export default async function handler(req, res) {
  try {
    const pc = await hasProductCols(sb);
    if (req.method === 'GET') {
      const product = pickProduct(req.query.product);
      const { data, error } = await scoped(sb.from('email_automation_sequence')
        .select('*, email_drafts(id,subject,from_name)'), product, pc)
        .order('step_number', { ascending: true });
      if (error) throw error;
      return res.status(200).json({ steps: data, product });
    }

    if (req.method === 'POST') {
      const { steps } = req.body;
      const product = pickProduct(req.body.product);
      if (!Array.isArray(steps) || !steps.length) return res.status(400).json({ error: 'steps[] required' });
      for (const s of steps) {
        if (!s.draft_id) return res.status(400).json({ error: 'every step needs a draft_id' });
      }

      const { error: delErr } = await scoped(sb.from('email_automation_sequence').delete().neq('step_number', -1), product, pc);
      if (delErr) throw delErr;

      const rows = steps.map((s, i) => ({
        step_number: i + 1,
        draft_id: s.draft_id,
        delay_days: Math.max(1, Number(s.delay_days) || 1),
        ...(pc ? { product } : {}),
      }));
      const { error: insErr } = await sb.from('email_automation_sequence').insert(rows);
      if (insErr) throw insErr;

      return res.status(200).json({ success: true, steps: rows.length, product });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
