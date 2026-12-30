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
      const num = (v) => Number(String(v == null ? '' : v).replace(/,/g, '')) || 0;
      const first = raw[0] || {};
      const legacy = !('call_date' in first) && ('calls_made' in first); // the old December report
      const cols = Object.keys(first);
      if (raw.length && !('call_date' in first) && !legacy) {
        const kind = ('last_disposal' in first || 'lead_id' in first) ? 'This card holds the lead-wise query (one row per lead), not the tracker card. Paste ai_call_tracker_card.sql into the question and choose "Replace original question".' : 'This card does not have the columns the tracker needs.';
        throw new Error(`${kind} Rows: ${raw.length}. Columns found: ${cols.join(', ') || 'none'}. Needed: call_date, product, disposal, calls, leads, minutes.`);
      }
      if (!legacy) {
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
      } else {
        // Old report: one row per day x product with 4 disposal columns. Turned into the same
        // day x product x disposal rows. "Other" = connected calls that are none of the 3 named ones.
        // "leads_generated" in that report is new leads created, not leads called, so leads stay 0.
        const MON = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
        for (const x of raw) {
          const m = String(x.date || '').match(/^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/);
          if (!m || !MON[m[1].toLowerCase()]) continue;
          const d = `${m[3]}-${String(MON[m[1].toLowerCase()]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`;
          const calls = num(x.calls_made);
          if (!calls) continue;
          const p = String(x.product || 'Unknown');
          const na = num(x.not_attended), it = num(x.shown_interest), ni = num(x.not_interested), nc = num(x.not_clear);
          const other = Math.max(0, calls - na - it - ni - nc);
          const mins = num(x.minutes_used_today);
          const parts = [['(Not attended)', na], ['Interested', it], ['Not interested', ni], ['Not clear', nc], ['Other', other]].filter((q) => q[1] > 0);
          const tot = parts.reduce((a, q) => a + q[1], 0) || 1;
          parts.forEach((q) => rows.push({ d, p, s: q[0], c: q[1], l: 0, m: mins * (q[1] / tot) }));
        }
      }
      if (raw.length && !rows.length) throw new Error(`The card returned ${raw.length} rows but none had a usable call_date (needs YYYY-MM-DD). First row: ${JSON.stringify(first).slice(0, 300)}`);
      cache = { at: Date.now(), rows, legacy };
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ rows: cache.rows, legacy: !!cache.legacy, as_of: new Date(cache.at).toISOString() });
  } catch (e) {
    return res.status(200).json({ error: 'failed', message: e.message });
  }
}
