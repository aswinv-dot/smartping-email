// pages/api/whatsapp/smartping.js
// Server-side proxy to SmartPing. The API key lives only in the Vercel env var SMARTPING_API_KEY.
const SMARTPING_URL = "https://backend.api-wa.co/campaign/smartping/api/v2";

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const key = process.env.SMARTPING_API_KEY;
  if (!key) return res.status(500).json({ error: "SMARTPING_API_KEY not set on server" });

  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
  const payload = { ...body, apiKey: key }; // always use the server key

  try {
    const r = await fetch(SMARTPING_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const text = await r.text();
    res.status(r.status);
    res.setHeader("Content-Type", r.headers.get("content-type") || "application/json");
    return res.send(text);
  } catch (err) {
    return res.status(502).json({ error: "SmartPing request failed", detail: err.message });
  }
}
