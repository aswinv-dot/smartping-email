// Signed login cookie for the CRM. Uses Web Crypto only, so the same file works
// in middleware.js (Edge runtime) and in the /api routes (Node).
// Token format:  v1.<base64url payload>.<base64url HMAC-SHA256 signature>
// The payload holds only the username and an expiry time, never a password.

const enc = new TextEncoder();

function b64u(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64u(str) {
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hmacKey(secret) {
  return globalThis.crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']
  );
}

async function signPayload(obj, secret) {
  const payload = b64u(enc.encode(JSON.stringify(obj)));
  const sig = new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(payload)));
  return `v1.${payload}.${b64u(sig)}`;
}

// extra (optional): { r: role, a: compact access map, t: time of the last database check, sh: 1 for the shared login }
export async function signSession(username, secret, maxAgeSec, extra) {
  return signPayload({ ...(extra || {}), u: username, exp: Date.now() + maxAgeSec * 1000 }, secret);
}

// Re-sign an existing session with new role / access, keeping its original expiry.
export async function resignSession(data, secret, extra) {
  return signPayload({ ...data, ...(extra || {}), u: data.u, exp: data.exp }, secret);
}

// Returns the full session { u, exp, r, a, t, sh } if genuine and not expired, otherwise null.
export async function readSession(token, secret) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3 || parts[0] !== 'v1' || !secret) return null;
    const ok = await globalThis.crypto.subtle.verify('HMAC', await hmacKey(secret), fromB64u(parts[2]), enc.encode(parts[1]));
    if (!ok) return null;
    const data = JSON.parse(new TextDecoder().decode(fromB64u(parts[1])));
    if (!data || typeof data.exp !== 'number' || data.exp < Date.now() || !data.u) return null;
    return data;
  } catch {
    return null;
  }
}

// Returns the username if the token is genuine and not expired, otherwise null.
export async function verifySession(token, secret) {
  const d = await readSession(token, secret);
  return d ? d.u : null;
}
