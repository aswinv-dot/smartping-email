import { createClient } from '@supabase/supabase-js';
import { rewriteTags } from '../../../../lib/stepVersions';
import { PROGRAMS, DEFAULT_PRODUCT, hasProductCols, scoped } from '../../../../lib/productFilter';

const sb = createClient(
  'https://oagsgovnxgiszofgytre.supabase.co',
  process.env.SUPABASE_KEY
);

// GET  -> for each drip step: which template is live, its version label, and the
//         next version label; plus every draft id that is already a version
//         (those must never be edited in place).
// POST -> { step_number, draft: {campaign_name, from_name, subject, preview_text,
//           domain, body}, apply_existing }
//         Saves the draft as a NEW template, rewrites its link tags for the new
//         version, and makes it live for that step. Only that one step's row is
//         changed. Nothing old is deleted or edited.
export default async function handler(req, res) {
  try {
    const pc = await hasProductCols(sb);
    const pick = (v) => (PROGRAMS.includes(String(v || '')) ? String(v) : DEFAULT_PRODUCT);
    if (req.method === 'GET') {
      const product = pick(req.query.product);
      const { data: seq, error: sErr } = await scoped(sb.from('email_automation_sequence')
        .select('step_number, draft_id, email_drafts(subject)'), product, pc).order('step_number', { ascending: true });
      if (sErr) throw sErr;
      const { data: vers, error: vErr } = await scoped(sb.from('email_step_versions')
        .select('step_number, draft_id, version_label, version_number'), product, pc);
      if (vErr) return res.status(200).json({ ready: false, error: vErr.message, steps: [], version_draft_ids: [] });
      const steps = (seq || []).map(s => {
        const mine = (vers || []).filter(v => v.step_number === s.step_number);
        const live = mine.find(v => String(v.draft_id) === String(s.draft_id));
        const maxN = mine.reduce((m, v) => Math.max(m, v.version_number), 0);
        return {
          step_number: s.step_number,
          draft_id: s.draft_id,
          subject: s.email_drafts?.subject || '',
          version_label: live ? live.version_label : null,
          next_label: `${s.step_number}.${maxN + 1}`,
        };
      });
      return res.status(200).json({ ready: true, steps, version_draft_ids: (vers || []).map(v => String(v.draft_id)) });
    }

    if (req.method === 'POST') {
      const { step_number, draft, apply_existing } = req.body || {};
      const product = pick(req.body && req.body.product);
      const step = Number(step_number);
      if (!Number.isInteger(step) || step < 1) return res.status(400).json({ error: 'step_number required' });
      if (!draft || !draft.body || !draft.subject) return res.status(400).json({ error: 'draft with subject and body required' });

      const { data: seqRow, error: sErr } = await scoped(sb.from('email_automation_sequence')
        .select('step_number, draft_id').eq('step_number', step), product, pc).maybeSingle();
      if (sErr) throw sErr;
      if (!seqRow) return res.status(400).json({ error: `Step ${step} is not in the sequence` });

      const { data: existing, error: vErr } = await scoped(sb.from('email_step_versions')
        .select('version_number, draft_id').eq('step_number', step), product, pc);
      if (vErr) return res.status(500).json({ error: 'Run email_step_versions.sql in Supabase first. (' + vErr.message + ')' });

      // Make sure the step's current template is on record as the baseline.
      const known = new Set((existing || []).map(v => String(v.draft_id)));
      if (!known.has(String(seqRow.draft_id))) {
        const base = (existing || []).length ? Math.max(...existing.map(v => v.version_number)) + 1 : 0;
        const { error: bErr } = await sb.from('email_step_versions').insert([{
          step_number: step, draft_id: String(seqRow.draft_id), version_label: `${step}.${base}`,
          version_number: base, activated_at: '2000-01-01T00:00:00Z', applies_to_existing: true,
          ...(pc ? { product } : {}),
        }]);
        if (bErr) throw bErr;
        existing.push({ version_number: base, draft_id: String(seqRow.draft_id) });
      }
      const k = Math.max(...existing.map(v => v.version_number)) + 1;

      const { html, count } = rewriteTags(draft.body, step, k);

      // The system names the version: "Drip_02" -> "Drip_02.1" -> "Drip_02.2".
      const { data: liveDraft } = await sb.from('email_drafts').select('campaign_name').eq('id', seqRow.draft_id).maybeSingle();
      const baseName = String(liveDraft?.campaign_name || '').trim().replace(/\.\d+$/, '') || `Drip_${String(step).padStart(2, '0')}`;
      const row = {
        campaign_name: `${baseName}.${k}`,
        from_name: draft.from_name || '',
        subject: draft.subject,
        preview_text: draft.preview_text || '',
        domain: draft.domain || 'emailers.terratern.in',
        body: html,
      };
      let ins = await sb.from('email_drafts').insert([product ? { ...row, product } : row]).select().single();
      if (ins.error && product && /product/i.test(ins.error.message)) {
        if (product !== 'Opportunity Card') throw new Error('Run add_draft_product.sql in Supabase first, then save again. (' + ins.error.message + ')');
        ins = await sb.from('email_drafts').insert([row]).select().single();
      }
      const newDraft = ins.data, dErr = ins.error;
      if (dErr) throw dErr;

      const label = `${step}.${k}`;
      const { data: vRow, error: iErr } = await sb.from('email_step_versions').insert([{
        step_number: step, draft_id: String(newDraft.id), version_label: label, version_number: k,
        activated_at: new Date().toISOString(), applies_to_existing: !!apply_existing,
        ...(pc ? { product } : {}),
      }]).select().single();
      if (iErr) {
        await sb.from('email_drafts').delete().eq('id', newDraft.id);
        throw iErr;
      }

      const { error: uErr } = await scoped(sb.from('email_automation_sequence')
        .update({ draft_id: newDraft.id }).eq('step_number', step), product, pc);
      if (uErr) {
        await sb.from('email_step_versions').delete().eq('id', vRow.id);
        await sb.from('email_drafts').delete().eq('id', newDraft.id);
        throw uErr;
      }

      return res.status(200).json({ success: true, draft: newDraft, version_label: label, tags_rewritten: count });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
