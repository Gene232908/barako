// Shared by every admin API route: JSON responses, body parsing, Firestore (admin SDK) and the admin check.
// Files under api/_lib are not deployed as their own routes.
//
// Env vars:
//   FIREBASE_SERVICE_ACCOUNT   the service-account JSON from Firebase → Project settings → Service accounts
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

export const ADMIN_UID = 'catKluqXCUWv5Pr8I37aCtXwsPl2';
export const ADMIN_EMAIL = 'gene@genemat.site';
// The project's public web API key, the same one the site ships in src/lib/firebase.ts.
const FIREBASE_WEB_API_KEY = 'AIzaSyA-dtqW6-g-SkTBiH-vhzPgRH1CL-WncPw';

export const send = (res, status, data) => {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(data));
};

export const readBody = async (req) => {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body || '{}');
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 20000) throw new Error('Body too large');
  }
  return JSON.parse(raw || '{}');
};

const adminApp = () => {
  if (getApps().length) return getApps()[0];
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('Server setup: FIREBASE_SERVICE_ACCOUNT is not set.');
  let account;
  try {
    account = JSON.parse(raw);
  } catch {
    throw new Error('Server setup: FIREBASE_SERVICE_ACCOUNT is not valid JSON. Paste the whole key file.');
  }
  // Pasting the key into an env var often turns its newlines into literal "\n".
  if (account.private_key) account.private_key = account.private_key.replace(/\\n/g, '\n');
  return initializeApp({ credential: cert(account) });
};

export const db = () => getFirestore(adminApp());

/**
 * True when the request carries a valid Firebase ID token for the admin account.
 * Google's accounts:lookup rejects forged, expired or revoked tokens. firebase-admin/auth is avoided on
 * purpose: it loads jwks-rsa → jose with require(), which crashes Vercel's Node 22 (ERR_REQUIRE_ESM).
 */
export async function isAdminRequest(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return false;
  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_WEB_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: token }),
  });
  if (!res.ok) return false;
  const user = (await res.json()).users?.[0];
  return !!user && !user.disabled && user.localId === ADMIN_UID && user.email === ADMIN_EMAIL;
}

/** Answers an admin-only POST route: checks method and admin token, then runs `actions[body.action]`. */
export async function adminRoute(req, res, tag, actions) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { ok: false, error: 'Method not allowed' });
  }
  try {
    if (!(await isAdminRequest(req))) return send(res, 401, { ok: false, error: 'Your admin session expired. Lock, then sign in again.' });
  } catch (err) {
    console.error(`[${tag}] setup error:`, err);
    return send(res, 500, { ok: false, error: String(err?.message || err) });
  }
  let body;
  try {
    body = await readBody(req);
  } catch {
    return send(res, 400, { ok: false, error: 'Invalid request' });
  }
  const run = Object.hasOwn(actions, body.action) ? actions[body.action] : null;
  if (!run) return send(res, 400, { ok: false, error: 'Unknown action' });
  try {
    return send(res, 200, await run(body));
  } catch (err) {
    console.error(`[${tag}] failed:`, err);
    return send(res, 500, { ok: false, error: String(err?.message || err) });
  }
}

/** Answers a Vercel Cron call: Vercel sends "Authorization: Bearer <CRON_SECRET>". */
export async function cronRoute(req, res, tag, run) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
    return send(res, 401, { ok: false, error: 'Unauthorized' });
  }
  try {
    return send(res, 200, await run());
  } catch (err) {
    console.error(`[${tag}] failed:`, err);
    return send(res, 500, { ok: false, error: String(err?.message || err) });
  }
}
