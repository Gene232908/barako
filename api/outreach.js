// POST /api/outreach { action: 'test' | 'run' } from the admin panel, with the admin's Firebase ID token.
//   test: sends the saved email (and follow-up) to your own inbox only.
//   run:  sends whatever is due right now, the same as the daily 1 PM run.
import { isAdminRequest, readBody, runOutreach, send, sendTest } from './_lib/outreach.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { ok: false, error: 'Method not allowed' });
  }
  try {
    if (!(await isAdminRequest(req))) return send(res, 401, { ok: false, error: 'Your admin session expired. Lock, then sign in again.' });
  } catch (err) {
    console.error('[outreach] setup error:', err);
    return send(res, 500, { ok: false, error: String(err?.message || err) });
  }

  let body;
  try {
    body = await readBody(req);
  } catch {
    return send(res, 400, { ok: false, error: 'Invalid request' });
  }

  try {
    if (body.action === 'test') return send(res, 200, await sendTest());
    if (body.action === 'run') return send(res, 200, await runOutreach('manual'));
    return send(res, 400, { ok: false, error: 'Unknown action' });
  } catch (err) {
    console.error('[outreach] failed:', err);
    return send(res, 500, { ok: false, error: String(err?.message || err) });
  }
}
