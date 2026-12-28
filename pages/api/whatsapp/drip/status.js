import { PROGRAMS, DEFAULT_PRODUCT, stateIdFor, productParam } from '../../../../lib/productFilter';
import { wsb as sb, MAX_STEPS, SEND_START_HOUR, SEND_END_HOUR, IST_OFFSET_MS, istHour, fetchAllRows, dripTablesReady } from '../../../../lib/waDrip';

// GET ?product=&from=&to=  (from/to = IST dates YYYY-MM-DD, both optional = all time)
// One shot for the WhatsApp Drip page: engine state, the 3 steps, pool counts, send counts, and every product's switch.
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  try {
    if (!(await dripTablesReady())) return res.status(200).json({ ready: false });
    const product = productParam(req.query.product) || DEFAULT_PRODUCT;
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || '')) ? req.query.from : null;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || '')) ? req.query.to : null;

    const sendsQ = () => {
      let q = sb.from('wa_drip_sends').select('id,step_number,status,sent_at,phone').eq('product', product);
      if (from) q = q.gte('sent_at', new Date(`${from}T00:00:00+05:30`).toISOString());
      if (to) q = q.lt('sent_at', new Date(Date.parse(`${to}T00:00:00+05:30`) + 86400000).toISOString());
      return q;
    };
    const [{ data: state }, { data: steps }, pool, sends, { data: allStates }, { data: allSteps }] = await Promise.all([
      sb.from('wa_drip_state').select('*').eq('id', stateIdFor(product)).maybeSingle(),
      sb.from('wa_drip_steps').select('*').eq('product', product).order('step_number', { ascending: true }),
      fetchAllRows(() => sb.from('wa_drip_pool').select('id,status,current_step').eq('product', product)),
      fetchAllRows(sendsQ),
      sb.from('wa_drip_state').select('id,status'),
      sb.from('wa_drip_steps').select('product,step_number'),
    ]);
    if (pool.error) throw pool.error;
    if (sends.error) throw sends.error;

    const counts = { active: 0, completed: 0, removed: 0 };
    const byStep = {};
    for (const r of pool.data) {
      counts[r.status] = (counts[r.status] || 0) + 1;
      if (r.status === 'active') byStep[r.current_step] = (byStep[r.current_step] || 0) + 1;
    }
    const stepStats = {};
    const leadsSent = new Set();
    for (const s of sends.data) {
      const k = (stepStats[s.step_number] = stepStats[s.step_number] || { sent: 0, failed: 0 });
      if (s.status === 'sent') { k.sent++; leadsSent.add(s.phone); } else k.failed++;
    }
    const todayStart = new Date(`${new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10)}T00:00:00+05:30`).toISOString();
    const { count: sentToday } = await sb.from('wa_drip_sends').select('id', { count: 'exact', head: true }).eq('product', product).eq('status', 'sent').gte('sent_at', todayStart);

    const stepList = [];
    for (let n = 1; n <= MAX_STEPS; n++) {
      const row = (steps || []).find(s => s.step_number === n);
      stepList.push({ step_number: n, registered: !!row, ...(row || {}), ...(stepStats[n] || { sent: 0, failed: 0 }), waiting_here: byStep[n - 1] || 0 });
    }
    const stOf = new Map((allStates || []).map(x => [x.id, x.status]));
    const engines = PROGRAMS.map(p => ({ product: p, status: stOf.get(stateIdFor(p)) || 'stopped', steps: (allSteps || []).filter(x => x.product === p).length }));
    const hour = istHour(Date.now());

    return res.status(200).json({
      ready: true, product,
      state: state || { status: 'stopped' },
      steps: stepList,
      pool_counts: counts,
      sent_in_range: sends.data.filter(s => s.status === 'sent').length,
      failed_in_range: sends.data.filter(s => s.status === 'failed').length,
      leads_messaged: leadsSent.size,
      sent_today: sentToday || 0,
      engines,
      send_window: { start: SEND_START_HOUR, end: SEND_END_HOUR, open_now: hour >= SEND_START_HOUR && hour < SEND_END_HOUR },
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
