import { signedIn } from '../../../lib/waDrip';

// AI Call Tracker (read-only). Reads one flat Metabase card (env METABASE_AICALL_URL):
// one row per day x product x disposal -> call_date, product, disposal, calls, leads, minutes.
// All totals, %s and the daily / weekly / monthly views are worked out in the page from these rows,
// so every tab uses the same numbers. Nothing is written anywhere.
let cache = null; // { at, rows }

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'GET only' });
  if (!(await signedIn(req))) return res.status(401).json({ error: 'Not signed in' });
  const url = process.env.METABASE_AICALL_URL;
  if (!url) return res.status(200).json({ error: 'not_configured', message: 'Add METABASE_AICALL_URL in Vercel (the public link of the AI Call Tracker card), then redeploy.' });
  try {
    if (!cache || Date.now() - cache.at > 60000 || req.query.fresh === '1') {
      const r = await fetch(url, { headers: { 'Accept-Encoding': 'identity' } });
      if (!r.ok) throw new Error(`Metabase card HTTP ${r.status}`);
      const raw = await r.json();
      if (!Array.isArray(raw)) throw new Error('Metabase card did not return rows');
      const rows = [];
      for (const x of raw) {
        const d = String(x.call_date || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
        rows.push({
          d,
          p: String(x.product || 'Unknown'),
          s: String(x.disposal || '').trim() || '(Not attended)',
          c: Number(x.calls) || 0,
          l: Number(x.leads) || 0,
          m: Number(x.minutes) || 0,
        });
      }
      cache = { at: Date.now(), rows };
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ rows: cache.rows, as_of: new Date(cache.at).toISOString() });
  } catch (e) {
    return res.status(200).json({ error: 'failed', message: e.message });
  }
}
