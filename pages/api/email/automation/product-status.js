import { createClient } from '@supabase/supabase-js';
import { PROGRAMS, productConnected } from '../../../../lib/productFilter';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  process.env.SUPABASE_KEY
);

// GET -> { enabled, programs }. enabled = product data is available (the pool's
// product column, or the cohort card), so a product choice can really filter
// the numbers. No personal data here.
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ enabled: await productConnected(sb), programs: PROGRAMS });
}
