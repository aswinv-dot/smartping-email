import { createClient } from '@supabase/supabase-js';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  process.env.SUPABASE_KEY
);

// Supabase returns at most 1000 rows per request, so the pool is read in pages.
async function fetchAllPool() {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('email_automation_pool').select('id,status,current_step')
      .order('id', { ascending: true }).range(from, from + 999);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

// One-shot GET for the automation page: engine state, sequence, pool
// counts, all in one call.
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const [{ data: state }, { data: sequence }, pool, { count: sentTodayAuto }] = await Promise.all([
      sb.from('email_automation_state').select('*').eq('id', 'default').single(),
      sb.from('email_automation_sequence').select('*, email_drafts(id,subject,from_name)').order('step_number', { ascending: true }),
      fetchAllPool(),
      sb.from('email_sends').select('id', { count: 'exact', head: true }).eq('source', 'automation').eq('status', 'sent')
        .gte('created_at', `${new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)}T00:00:00Z`),
    ]);

    const counts = { active: 0, completed: 0, removed: 0 };
    const byStep = {};
    (pool || []).forEach(r => {
      counts[r.status] = (counts[r.status] || 0) + 1;
      if (r.status === 'active') byStep[r.current_step] = (byStep[r.current_step] || 0) + 1;
    });

    return res.status(200).json({
      state: state || { status: 'stopped' },
      sequence: sequence || [],
      pool_counts: counts,
      pool_by_step: byStep,
      sent_today_by_automation: sentTodayAuto || 0,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
