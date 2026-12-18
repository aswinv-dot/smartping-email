// Signs the user out: clears the crm_auth cookie (it is HttpOnly, so only the
// server can remove it). The browser then goes back to the login page at "/".
export default function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `crm_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure}`
  );
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ ok: true });
}
