// Shared by api/outreach-cron.js (daily 1 PM PH send) and api/outreach.js (admin "Send test" / "Send now").
// Files under api/_lib are not deployed as their own routes.
//
// Env vars:
//   SMTP_USER / SMTP_PASS / SMTP_HOST / SMTP_PORT  same as api/contact.js (Gmail App Password)
//   CONTACT_TO                 where test emails go (defaults to SMTP_USER)
//   FIREBASE_SERVICE_ACCOUNT   the service-account JSON from Firebase → Project settings → Service accounts
//   CRON_SECRET                any long random string; Vercel sends it with every cron call
import nodemailer from 'nodemailer';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

export const ADMIN_UID = 'catKluqXCUWv5Pr8I37aCtXwsPl2';
export const ADMIN_EMAIL = 'gene@genemat.site';
// The project's public web API key, the same one the site ships in src/lib/firebase.ts.
const FIREBASE_WEB_API_KEY = 'AIzaSyA-dtqW6-g-SkTBiH-vhzPgRH1CL-WncPw';

const DAY = 86_400_000;
const MAX_PER_RUN = 40;
const MAX_ATTEMPTS = 3;
const GAP_MS = 1500;
// vercel.json caps these functions at 60s; stop starting new emails well before that.
const TIME_BUDGET_MS = 45_000;
const PH_OFFSET_MS = 8 * 3_600_000;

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

/** "2026-12-05" for the given instant in Philippine time. */
export const phDate = (ms) => new Date(ms + PH_OFFSET_MS).toISOString().slice(0, 10);

/** Whole calendar days between two instants, counted in Philippine time. */
export const phDaysBetween = (from, to) => Math.round((Date.parse(phDate(to)) - Date.parse(phDate(from))) / DAY);

const escapeHtml = (s) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const fill = (text, r) =>
  text
    .replace(/\{name\}/gi, r.name?.trim() || 'there')
    .replace(/\{company\}/gi, r.company?.trim() || 'your team');

const htmlOf = (text) =>
  `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#111;white-space:pre-wrap">${escapeHtml(text)}</div>`;

const transporter = () => {
  const { SMTP_USER, SMTP_PASS, SMTP_HOST = 'smtp.gmail.com', SMTP_PORT = '465' } = process.env;
  if (!SMTP_USER || !SMTP_PASS) throw new Error('SMTP_USER / SMTP_PASS are not set');
  return nodemailer.createTransport({
    pool: true,
    maxConnections: 1,
    host: SMTP_HOST,
    port: Number(SMTP_PORT),
    secure: Number(SMTP_PORT) === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });
};

const fromOf = (settings) => {
  const name = String(settings.fromName || '').replace(/["\r\n]/g, '').trim();
  return name ? `"${name}" <${process.env.SMTP_USER}>` : process.env.SMTP_USER;
};

async function loadSettings(store) {
  const snap = await store.doc('outreach/settings').get();
  return snap.exists ? snap.data() : null;
}

async function loadAttachment(store, attachment) {
  if (!attachment?.fileId || !attachment.chunks) return null;
  const refs = Array.from({ length: attachment.chunks }, (_, i) => store.doc(`outreach_file/${attachment.fileId}_${i}`));
  const snaps = await store.getAll(...refs);
  if (snaps.some((s) => !s.exists)) throw new Error('The saved PDF is incomplete. Upload it again.');
  const content = Buffer.from(snaps.map((s) => s.data().data).join(''), 'base64');
  return { filename: attachment.name, content, contentType: 'application/pdf' };
}

const firstEmail = (settings, r, pdf) => {
  const text = fill(settings.body, r);
  return {
    subject: fill(settings.subject, r),
    text,
    html: htmlOf(text),
    attachments: pdf ? [pdf] : [],
  };
};

// Sent as a reply in the same thread as the first email, without the PDF again.
const followupEmail = (settings, r) => {
  const text = fill(settings.followupBody, r);
  const thread = r.messageId ? { inReplyTo: r.messageId, references: [r.messageId] } : {};
  return { subject: `Re: ${fill(settings.subject, r)}`, text, html: htmlOf(text), ...thread };
};

const missing = (settings) => {
  if (!settings) return 'Nothing saved yet. Write and save your email first.';
  if (!settings.subject?.trim() || !settings.body?.trim()) return 'Subject and message are required.';
  if (!settings.attachment?.fileId) return 'Attach your PDF first.';
  return null;
};

/** Sends the saved email to the admin's own inbox. Touches no recipient. */
export async function sendTest() {
  const store = db();
  const settings = await loadSettings(store);
  const problem = missing(settings);
  if (problem) return { ok: false, error: problem };
  const pdf = await loadAttachment(store, settings.attachment);
  const mail = transporter();
  const to = process.env.CONTACT_TO || process.env.SMTP_USER;
  const sample = { name: 'Gene', company: 'Test Company' };
  try {
    const info = await mail.sendMail({ from: fromOf(settings), to, ...firstEmail(settings, sample, pdf) });
    if (settings.followupBody?.trim()) {
      await mail.sendMail({ from: fromOf(settings), to, ...followupEmail(settings, { ...sample, messageId: info.messageId }) });
    }
    return { ok: true, to };
  } finally {
    mail.close();
  }
}

const isDueFirst = (r) => r.status === 'pending' || (r.status === 'failed' && !r.sentAt && (r.attempts || 0) < MAX_ATTEMPTS);

const isDueFollowup = (r, settings, now) =>
  settings.followupBody?.trim() &&
  settings.followupDays > 0 &&
  r.status === 'sent' &&
  r.sentAt &&
  !r.followupAt &&
  (r.followupAttempts || 0) < MAX_ATTEMPTS &&
  // By calendar day: the daily run starts at a different minute each day, so a 24h count could slip a day.
  phDaysBetween(r.sentAt, now) >= settings.followupDays;

/**
 * Sends what is due: the first email to every ticked recipient that never got it, and the follow-up
 * to ticked recipients whose first email is older than followupDays. Each email goes out once:
 * a recipient is claimed in a transaction before sending, so overlapping runs never double-send.
 */
export async function runOutreach(trigger) {
  const started = Date.now();
  const store = db();
  const runRef = trigger === 'cron' ? store.doc(`outreach_runs/cron-${phDate(started)}`) : store.collection('outreach_runs').doc();
  const base = { trigger, at: started, sent: 0, followups: 0, failed: 0, left: 0, details: [] };

  if (trigger === 'cron') {
    try {
      // Vercel can call a cron twice; only the first call of the day gets to create this.
      await runRef.create({ ...base, status: 'running' });
    } catch {
      return { ok: true, skipped: 'Already ran today' };
    }
  }

  const finish = async (data) => {
    const result = { ...base, ...data, finishedAt: Date.now() };
    await runRef.set(result);
    return { ok: true, ...result };
  };

  const settings = await loadSettings(store);
  if (trigger === 'cron' && !settings?.enabled) return finish({ status: 'skipped', note: 'Automation is off.' });
  const problem = missing(settings);
  if (problem) return finish({ status: 'skipped', note: problem });

  const snap = await store.collection('outreach_recipients').where('selected', '==', true).get();
  const now = Date.now();
  const recipients = snap.docs.map((d) => ({ ref: d.ref, ...d.data() })).filter((r) => !r.sendingAt);
  const queue = [
    ...recipients.filter((r) => isDueFollowup(r, settings, now)).map((r) => ({ r, kind: 'followup' })),
    ...recipients
      .filter(isDueFirst)
      .sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0))
      .map((r) => ({ r, kind: 'first' })),
  ];
  if (!queue.length) return finish({ status: 'done', note: 'Nobody due today.' });

  const pdf = await loadAttachment(store, settings.attachment);
  const mail = transporter();
  const details = [];
  let processed = 0;

  try {
    for (const { r, kind } of queue) {
      if (processed >= MAX_PER_RUN || Date.now() - started > TIME_BUDGET_MS) break;

      const claimed = await store.runTransaction(async (tx) => {
        const fresh = await tx.get(r.ref);
        const d = fresh.data();
        if (!fresh.exists || !d.selected || d.sendingAt) return false;
        if (kind === 'first' ? !isDueFirst(d) : !isDueFollowup(d, settings, Date.now())) return false;
        tx.update(r.ref, { sendingAt: Date.now() });
        return true;
      });
      if (!claimed) continue;
      processed += 1;

      const at = Date.now();
      try {
        const message = kind === 'first' ? firstEmail(settings, r, pdf) : followupEmail(settings, r);
        const info = await mail.sendMail({ from: fromOf(settings), to: r.email, ...message });
        await r.ref.update(
          kind === 'first'
            ? { status: 'sent', sentAt: at, messageId: info.messageId, lastError: null, sendingAt: null }
            : { status: 'followed-up', followupAt: at, lastError: null, sendingAt: null },
        );
        details.push({ email: r.email, kind, ok: true });
      } catch (err) {
        const error = String(err?.response || err?.message || err).slice(0, 300);
        await r.ref.update(
          kind === 'first'
            ? { status: 'failed', attempts: (r.attempts || 0) + 1, lastError: error, lastAttemptAt: at, sendingAt: null }
            : { followupAttempts: (r.followupAttempts || 0) + 1, lastError: error, lastAttemptAt: at, sendingAt: null },
        );
        details.push({ email: r.email, kind, ok: false, error });
        // Gmail's daily sending limit: everything after this would fail too.
        if (/Daily user sending limit|5\.4\.5|550 5\.4\.5/i.test(error)) break;
      }
      await new Promise((ok) => setTimeout(ok, GAP_MS));
    }
  } finally {
    mail.close();
  }

  const ok = details.filter((d) => d.ok);
  return finish({
    status: 'done',
    sent: ok.filter((d) => d.kind === 'first').length,
    followups: ok.filter((d) => d.kind === 'followup').length,
    failed: details.length - ok.length,
    left: Math.max(0, queue.length - details.length),
    details,
  });
}
