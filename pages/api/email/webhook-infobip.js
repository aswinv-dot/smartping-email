import { createClient } from '@supabase/supabase-js';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im9hZ3Nnb3ZueGdpc3pvZmd5dHJlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODA1MzA1MjgsImV4cCI6MjA5NjEwNjUyOH0.V3eNIE3PXAcMuS3Gv0tBb3kqjVRAI25tSj8ED5W7vmI'
);

// Receives Infobip Email reports. Two kinds arrive here:
//   1) Delivery reports (notifyUrl):  { results: [ { messageId, status: { groupName: 'DELIVERED'|'REJECTED'|'UNDELIVERABLE'|... } } ] }
//   2) Open / click events (trackingUrl, set in lib/infobip.js): shape differs,
//      so every item is read tolerantly (status.groupName OR eventType/type/event).
// Every item is handled on its own: one bad item can no longer stop the rest
// of the batch (the old code could stop after the first row of a request).
// The first item of every request is logged to the Vercel logs as
// "[infobip-webhook]" so the real payload format can be checked.

function classify(r) {
  const group = String(r?.status?.groupName || '').toUpperCase();
  const type = String(r?.notificationType || r?.eventType || r?.type || r?.event || r?.trackingType || '').toUpperCase();
  const k = group || type;
  if (k === 'DELIVERED') return 'delivered';
  if (k === 'SEEN' || k === 'OPEN' || k === 'OPENED') return 'opened';
  if (k === 'CLICKED' || k === 'CLICK') return 'clicked';
  if (k === 'REJECTED' || k === 'UNDELIVERABLE') return 'failed';
  return null;
}

// Gmail (and some security scanners) load the tracking image the instant mail
// arrives, before any person opens it. Those "opens" are not real reads and
// would also block the real open from being saved (only the first open is kept).
// Skip an OPENED event when:
//   1) the browser string carries Google's prefetch fingerprint (Edge/12.246), or
//   2) it comes from a Google address (66.249.x.x) within 2 minutes of the send.
// Real opens (e.g. "GoogleImageProxy" long after sending, or any other address)
// are saved as before.
const AUTO_OPEN_WINDOW_MS = 2 * 60 * 1000;
function isAutomaticOpen(r, sentAtIso) {
  const ua = String(r?.recipientInfo?.userAgent || '');
  const ip = String(r?.recipientInfo?.ipAddress || '');
  if (/Edge\/12\.246/.test(ua)) return true;
  if (ip.startsWith('66.249.') && sentAtIso) {
    const evMs = Number(r?.sendDateTime) || Date.now();
    const sentMs = new Date(sentAtIso).getTime();
    if (Number.isFinite(sentMs) && evMs - sentMs < AUTO_OPEN_WINDOW_MS) return true;
  }
  return false;
}

async function bump(email, field) {
  try { await sb.rpc('bump_email_contact_stats', { p_email: email, [field]: 1 }); } catch (e) { /* stats are best-effort */ }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const body = req.body;
    const results = Array.isArray(body) ? body : (body?.results || body?.events || body?.trackingEvents || (body?.notificationType ? [body] : []));

    if (results.length) {
      try { console.log('[infobip-webhook]', results.length, 'item(s); first:', JSON.stringify(results[0]).slice(0, 1500)); } catch (e) {}
    } else {
      try { console.log('[infobip-webhook] no items; body:', JSON.stringify(body).slice(0, 1500)); } catch (e) {}
    }

    let handled = 0, skipped = 0;
    for (const r of results) {
      try {
        const messageId = r?.messageId || r?.message_id;
        const kind = classify(r);
        if (!messageId || !kind) { skipped++; continue; }
        const now = new Date().toISOString();

        if (kind === 'delivered') {
          const { data } = await sb.from('email_sends').update({ delivered_at: now })
            .eq('infobip_message_id', messageId).is('delivered_at', null).select('email');
          if (data?.length) await bump(data[0].email, 'p_delivered');
        } else if (kind === 'opened') {
          const { data: rows } = await sb.from('email_sends').select('sent_at').eq('infobip_message_id', messageId).limit(1);
          if (isAutomaticOpen(r, rows?.[0]?.sent_at)) {
            console.log('[infobip-webhook] ignored automatic open for', r?.recipient || messageId);
            skipped++; continue;
          }
          const { data } = await sb.from('email_sends').update({ opened_at: now })
            .eq('infobip_message_id', messageId).is('opened_at', null).select('email');
          if (data?.length) await bump(data[0].email, 'p_opened');
        } else if (kind === 'clicked') {
          const { data } = await sb.from('email_sends').update({ clicked_at: now })
            .eq('infobip_message_id', messageId).is('clicked_at', null).select('email');
          if (data?.length) await bump(data[0].email, 'p_clicked');
        } else if (kind === 'failed') {
          const { data } = await sb.from('email_sends')
            .update({ status: 'failed', error: r?.status?.description || r?.status?.groupName || 'failed' })
            .eq('infobip_message_id', messageId).select('email');
          if (data?.length) await bump(data[0].email, 'p_bounced');
        }
        handled++;
      } catch (e) {
        console.error('[infobip-webhook] item failed:', e.message);
      }
    }
    return res.status(200).json({ success: true, processed: results.length, handled, skipped });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
