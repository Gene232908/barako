// GET /api/outreach-cron: called by Vercel Cron daily at 05:00 UTC (1 PM Philippine time), see vercel.json.
import { runOutreach, send } from './_lib/outreach.js';

export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    return send(res, 401, { ok: false, error: 'Unauthorized' });
  }
  try {
    return send(res, 200, await runOutreach('cron'));
  } catch (err) {
    console.error('[outreach-cron] failed:', err);
    return send(res, 500, { ok: false, error: String(err?.message || err) });
  }
}
