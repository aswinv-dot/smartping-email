// Template versions for drip steps (2.0, 2.1, 2.2 ...).
//
// Rule: a lead gets the newest version of a step that was live on the day the
// lead joined the pool. A version saved with "applies_to_existing" is also used
// for every lead who has not yet received that step. Leads already past the
// step are never emailed that step again, so old sends keep their old version.
//
// Everything here fails safe: if the versions table is missing or anything is
// odd, resolveDraft() returns the step's current template, which is exactly
// what the engine used before versions existed.

// Rewrites the drip link tags inside an email body for a new version, e.g.
// step 2, version 1 ->  utm_campaign=GOC_DripMarketing_2_1
//                       utm_adset=GOC_DripMarketing2_1, utm_placement=GOC_DripMarketing2_1
// Also drops a stray trailing "/" after the campaign tag.
export function rewriteTags(html, step, k) {
  let count = 0;
  const out = String(html || '')
    .replace(/(utm_campaign=[A-Za-z]+_DripMarketing_)\d+(?:_\d+)?\/?/g, (_, p) => { count++; return `${p}${step}_${k}`; })
    .replace(/(utm_(?:adset|placement)=[A-Za-z]+_DripMarketing)_?\d+(?:_\d+)?/g, (_, p) => { count++; return `${p}${step}_${k}`; });
  return { html: out, count };
}

// Loads every version row plus the templates they point at. Returns null when
// the table is not there (or empty), so the caller falls back to old behaviour.
export async function loadVersionCtx(sb, product) {
  try {
    let q = sb.from('email_step_versions')
      .select('step_number, draft_id, version_label, version_number, activated_at, applies_to_existing');
    if (product) q = q.eq('product', product); // product column exists after product_engines.sql
    const { data: rows, error } = await q;
    if (error || !Array.isArray(rows) || !rows.length) return null;
    const ids = [...new Set(rows.map(r => String(r.draft_id)))];
    const { data: drafts, error: dErr } = await sb.from('email_drafts')
      .select('id, subject, body, from_name').in('id', ids);
    if (dErr || !Array.isArray(drafts)) return null;
    const byStep = new Map();
    for (const r of rows) {
      const v = {
        draft_id: String(r.draft_id),
        activated_ms: new Date(r.activated_at).getTime(),
        applies_to_existing: !!r.applies_to_existing,
      };
      if (!byStep.has(r.step_number)) byStep.set(r.step_number, []);
      byStep.get(r.step_number).push(v);
    }
    return { byStep, drafts: new Map(drafts.map(d => [String(d.id), d])) };
  } catch (e) {
    console.error('loadVersionCtx failed, using current templates:', e.message);
    return null;
  }
}

// Which template should this lead get for this step?
export function resolveDraft(ctx, contact, step) {
  const live = step.email_drafts;
  try {
    if (!ctx) return live;
    const vs = ctx.byStep.get(step.step_number);
    if (!vs || !vs.length) return live;
    // If someone set this step's template by hand on the sequence page to a
    // draft that is not one of its versions, that choice wins.
    if (!vs.some(v => v.draft_id === String(step.draft_id))) return live;
    const added = contact && contact.added_at ? new Date(contact.added_at).getTime() : 0;
    let best = null;
    for (const v of vs) {
      if (!(v.applies_to_existing || v.activated_ms <= added)) continue;
      if (!best || v.activated_ms > best.activated_ms) best = v;
    }
    if (!best) return live;
    return ctx.drafts.get(best.draft_id) || live;
  } catch (e) {
    return live;
  }
}
