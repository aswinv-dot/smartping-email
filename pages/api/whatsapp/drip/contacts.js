import { PROGRAMS, productParam } from '../../../../lib/productFilter';
import { wsb as sb, fetchAllRows, signedIn, dripTablesReady } from '../../../../lib/waDrip';

// WhatsApp Contacts: every lead in the WhatsApp drip pool, with message counts. Read-only.
//   GET ?product&bde&step&status&search&limit&offset
// step: "0" = no message yet, "1".."3" = highest step already sent.
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!(await signedIn(req))) return res.status(401).json({ error: 'Please sign in again' });
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (!(await dripTablesReady())) return res.status(200).json({ ready: false });
    const prod = productParam(req.query.product);
    const status = ['active', 'completed', 'removed'].includes(req.query.status) ? req.query.status : null;
    const bde = String(req.query.bde || '').trim();
    const step = /^[0-3]$/.test(String(req.query.step || '')) ? Number(req.query.step) : null;
    const search = String(req.query.search || '').trim().toLowerCase();
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    const [pr, sr] = await Promise.all([
      fetchAllRows(() => sb.from('wa_drip_pool').select('id,phone,fullname,email,lead_id,product,bde_name,status,current_step,last_sent_at,removed_reason,added_at')),
      fetchAllRows(() => sb.from('wa_drip_sends').select('phone,step_number,status,sent_at')),
    ]);
    if (pr.error) throw pr.error;
    if (sr.error) throw sr.error;
    const agg = new Map();
    for (const s of sr.data) {
      const a = agg.get(s.phone) || { sent: 0, failed: 0, top: 0 };
      if (s.status === 'sent') { a.sent++; if (s.step_number > a.top) a.top = s.step_number; } else a.failed++;
      agg.set(s.phone, a);
    }
    let rows = pr.data.map(p => { const a = agg.get(p.phone) || { sent: 0, failed: 0, top: 0 }; return { ...p, sent: a.sent, failed: a.failed, top_step: a.top }; });
    const bdes = [...new Set(rows.filter(r => !prod || r.product === prod).map(r => r.bde_name).filter(Boolean))].sort();
    if (prod) rows = rows.filter(r => r.product === prod);
    if (status) rows = rows.filter(r => r.status === status);
    if (bde) rows = rows.filter(r => (bde === '(none)' ? !r.bde_name : r.bde_name === bde));
    if (step != null) rows = rows.filter(r => r.top_step === step);
    if (search) rows = rows.filter(r => [r.fullname, r.email, r.phone, r.lead_id].some(v => String(v || '').toLowerCase().includes(search)));
    rows.sort((a, b) => String(b.added_at || '').localeCompare(String(a.added_at || '')));
    return res.status(200).json({ ready: true, total: rows.length, bdes, products: PROGRAMS, contacts: rows.slice(offset, offset + limit) });
  } catch (e) {
    return res.status(500).json({ error: String(e.message || e) });
  }
}
