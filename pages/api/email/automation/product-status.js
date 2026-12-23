import { PROGRAMS, productConnected } from '../../../../lib/productFilter';

// GET -> { enabled, programs }. enabled = the cohort card is connected, so a
// product choice can really filter the numbers. No personal data here.
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ enabled: await productConnected(), programs: PROGRAMS });
}
