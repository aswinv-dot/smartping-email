import { createClient } from '@supabase/supabase-js';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9hZ3Nnb3ZueGdpc3pvZmd5dHJlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODA1MzA1MjgsImV4cCI6MjA5NjEwNjUyOH0.V3eNIE3PXAcMuS3Gv0tBb3kqjVRAI25tSj8ED5W7vmI'
);

// Reads a whole table in pages of 1000 (Supabase's per-request cap).
async function readAll(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

const MAX_ROWS = 500;
const byWhenDesc = (a, b) => String(b.when || '').localeCompare(String(a.when || ''));

// GET -> the three lists behind the "Bad emails" panel (read-only):
//   blocked — removed by the email validator (with the reason)
//   bounced — Infobip said "not delivered" / "rejected" (dead addresses; cannot be pushed)
//   manual  — removed by hand or any other way
// Unsubscribed addresses are left out of every list and can never be pushed.
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const pool = await readAll(() => sb.from('email_automation_pool').select('*').order('id', { ascending: true }));
    const unsubs = new Set((await readAll(() => sb.from('email_unsubscribes').select('email').order('email', { ascending: true })))
      .map(u => String(u.email || '').toLowerCase()));
    const failed = await readAll(() => sb.from('email_sends')
      .select('id,email,error,sent_at,automation_step')
      .eq('source', 'automation').eq('status', 'failed').not('error', 'is', null)
      .order('id', { ascending: true }));

    const poolBy = new Map(pool.map(p => [String(p.email || '').toLowerCase(), p]));

    // Latest bounce per address.
    const bounce = new Map();
    for (const f of failed) {
      const key = String(f.email || '').toLowerCase();
      const prev = bounce.get(key);
      if (!prev || String(f.sent_at || '') > String(prev.sent_at || '')) bounce.set(key, f);
    }

    const bounced = [...bounce.entries()].filter(([email]) => !unsubs.has(email)).map(([email, f]) => {
      const p = poolBy.get(email) || {};
      return { email, fullname: p.fullname || null, reason: f.error, when: f.sent_at || null, step: f.automation_step ?? null, pool_status: p.status || null };
    }).sort(byWhenDesc);

    const blocked = [], manual = [];
    for (const p of pool) {
      const email = String(p.email || '').toLowerCase();
      if (p.status !== 'removed' || unsubs.has(email) || bounce.has(email)) continue;
      const row = { email, fullname: p.fullname || null, reason: p.removed_reason || null, when: p.removed_at || p.updated_at || null, step: p.current_step ?? 0, pool_status: p.status };
      if (String(p.removed_reason || '').startsWith('blocked')) blocked.push(row); else manual.push(row);
    }
    blocked.sort(byWhenDesc); manual.sort(byWhenDesc);

    return res.status(200).json({
      columns_ready: pool.length ? Object.prototype.hasOwnProperty.call(pool[0], 'removed_reason') : true,
      counts: { blocked: blocked.length, bounced: bounced.length, manual: manual.length },
      blocked: blocked.slice(0, MAX_ROWS), bounced: bounced.slice(0, MAX_ROWS), manual: manual.slice(0, MAX_ROWS),
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
