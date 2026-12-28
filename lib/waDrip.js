// Shared helpers for the WhatsApp drip engine (SmartPing). Kept separate from the email engine on purpose.
import { createClient } from '@supabase/supabase-js';
import { verifySession } from './crmSession';

export const wsb = createClient('https://oagsgovnxgiszofgytre.supabase.co', process.env.SUPABASE_KEY);

export const SMARTPING_URL = 'https://backend.api-wa.co/campaign/smartping/api/v2';
export const MAX_STEPS = 3;
export const MAX_PER_TICK = 300;      // per product, per run (same safety cap as the email engine)
export const SEND_START_HOUR = 9;     // IST: nothing is sent before 9 AM ...
export const SEND_END_HOUR = 20;      // ... or after 8 PM
export const IST_OFFSET_MS = 330 * 60000;

// The values a step's template can take, in the order the template expects them.
export const PARAM_FIELDS = ['first_name', 'full_name', 'bde_name', 'mobile'];

export const istDayNumber = (ms) => Math.floor((ms + IST_OFFSET_MS) / 86400000);
export const istHour = (ms) => new Date(ms + IST_OFFSET_MS).getUTCHours();

// Same card reading rules as the email engine.
export function istDateKey(v) {
  if (!v) return '';
  const str = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  const d = new Date(str);
  if (isNaN(d)) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// A real BDE name, or null (empty, dummy, virtual, counsellor...). Same rule as email.
export function cleanBde(v) {
  const t = String(v == null ? '' : v).replace(/[<>"\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!t || /^(null|none|n\/a|-|—)$/i.test(t) || /dummy|bde|virtual|counsel/i.test(t)) return null;
  return t;
}

// Indian mobile -> "91XXXXXXXXXX", or null when it can't be a real mobile number.
export function normalizePhone(raw) {
  let d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  if (d.length !== 10 || !/^[6-9]/.test(d)) return null;
  if (/^(\d)\1{9}$/.test(d)) return null; // 9999999999, 8888888888 ...
  return '91' + d;
}

const cap = (w) => (w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w);
export function firstName(full) {
  const w = String(full || '').trim().split(/\s+/)[0] || '';
  return w ? cap(w) : 'there';
}

// Values for one lead, by field name.
export function paramValue(field, lead) {
  switch (field) {
    case 'first_name': return firstName(lead.fullname);
    case 'full_name': return String(lead.fullname || '').trim() || 'there';
    case 'bde_name': return cleanBde(lead.bde_name) || 'TerraTern';
    case 'mobile': return String(lead.phone || '');
    default: return '';
  }
}
export const buildParams = (fields, lead) => (Array.isArray(fields) ? fields : []).map(f => paramValue(f, lead));

// Sends one WhatsApp template through SmartPing's API campaign. Throws with the reason on failure.
export async function sendSmartPing({ campaignName, phone, lead, fields, mediaUrl }) {
  const key = process.env.SMARTPING_API_KEY;
  if (!key) throw new Error('SMARTPING_API_KEY not set on server');
  const payload = {
    apiKey: key,
    campaignName,
    destination: phone,
    userName: String(lead.fullname || '').trim() || 'User',
    templateParams: buildParams(fields, lead),
    source: 'wa-drip',
    media: mediaUrl ? { url: mediaUrl, filename: 'media' } : {},
    buttons: [], carouselCards: [], location: {}, attributes: {},
    paramsFallbackValue: { FirstName: firstName(lead.fullname) },
  };
  const r = await fetch(SMARTPING_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const text = await r.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { raw: text.slice(0, 200) }; }
  if (!r.ok) throw new Error(`SmartPing HTTP ${r.status}: ${(data.message || data.error || text || '').toString().slice(0, 160)}`);
  return data;
}

// Supabase returns at most 1000 rows per request, so large tables are read in pages.
export async function fetchAllRows(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().order('id', { ascending: true }).range(from, from + 999);
    if (error) return { data: null, error };
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return { data: out, error: null };
}

// True once whatsapp_drip.sql has been run.
let tableCache = { at: 0, val: null };
export async function dripTablesReady() {
  if (tableCache.val !== null && Date.now() - tableCache.at < 30000) return tableCache.val;
  let val = false;
  try { const { error } = await wsb.from('wa_drip_state').select('id').limit(1); val = !error; } catch (e) { val = false; }
  if (val) tableCache = { at: Date.now(), val }; // a "not ready" answer is never cached, so the page works the moment the SQL is run
  return val;
}

// Payments card amounts arrive as text with commas ("200,000"); plain Number() of that is NaN.
export function moneyNum(v) {
  const n = Number(String(v == null ? '' : v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

// The CRM login check used by the pages that list names, phones and payments
// (the middleware leaves /api/* open for the cron worker, so these APIs check the cookie themselves).
export async function signedIn(req) {
  const user = process.env.CRM_USERNAME, pass = process.env.CRM_PASSWORD, secret = process.env.SESSION_SECRET;
  if ((!user || !pass) && !secret) return true; // same fail-open as the middleware
  const v = req.cookies && req.cookies.crm_auth;
  if (!v) return false;
  if (v.startsWith('v1.')) return !!(secret && (await verifySession(v, secret)));
  return !!(user && pass && v === Buffer.from(`${user}:${pass}`).toString('base64'));
}
