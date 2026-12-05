import {
  collection,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { getFirebaseDb } from '../../lib/firebase';
import { adminIdToken } from './adminAuth';

// Written here by the admin (firestore.rules: admin only), read and sent by api/_lib/outreach.js.

export interface Attachment {
  fileId: string;
  name: string;
  size: number;
  chunks: number;
}

export interface OutreachSettings {
  fromName: string;
  subject: string;
  body: string;
  followupBody: string;
  followupDays: number;
  enabled: boolean;
  attachment: Attachment | null;
  updatedAt?: number;
}

export type RecipientStatus = 'pending' | 'sent' | 'followed-up' | 'failed' | 'replied' | 'opted-out';

export interface Recipient {
  id: string;
  email: string;
  name: string;
  company: string;
  selected: boolean;
  status: RecipientStatus;
  addedAt: number;
  sentAt?: number;
  followupAt?: number;
  attempts?: number;
  followupAttempts?: number;
  lastError?: string | null;
  sendingAt?: number | null;
}

export interface OutreachRun {
  id: string;
  trigger: 'cron' | 'manual';
  status: 'running' | 'done' | 'skipped';
  at: number;
  finishedAt?: number;
  sent: number;
  followups: number;
  failed: number;
  left: number;
  note?: string;
  details: { email: string; kind: 'first' | 'followup'; ok: boolean; error?: string }[];
}

export const DEFAULT_SETTINGS: OutreachSettings = {
  fromName: 'Gene Wagas',
  subject: 'Web Developer application: Gene Wagas',
  body: `Hi {name},

I'm Gene, a web developer from the Philippines. I build fast, modern websites and web apps with React, TypeScript and Firebase. I'd love to be considered for any web development role at {company}.

My CV is attached, and you can see my work at https://www.genemat.site

Thank you for your time.

Gene Wagas

If this isn't relevant to you, just reply "no thanks" and I won't email again.`,
  followupBody: `Hi {name},

Just following up on my email below in case it got buried. I'd be glad to share more about my work or jump on a quick call.

Thanks,
Gene`,
  followupDays: 5,
  enabled: false,
  attachment: null,
};

export const MAX_PDF_BYTES = 5 * 1024 * 1024;
// Firestore documents cap at 1 MiB; base64 chunks of this size leave room to spare.
const CHUNK_CHARS = 700_000;

const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/;

const store = () => {
  const db = getFirebaseDb();
  if (!db) throw new Error('Firestore is unavailable');
  return db;
};

// Firestore IDs can't contain "/", so encode the address; one document per email also blocks duplicates.
const idFor = (email: string) => encodeURIComponent(email.toLowerCase());

export function subscribeSettings(cb: (s: OutreachSettings | null) => void, onError: (m: string) => void) {
  return onSnapshot(
    doc(store(), 'outreach', 'settings'),
    (snap) => cb(snap.exists() ? { ...DEFAULT_SETTINGS, ...(snap.data() as Partial<OutreachSettings>) } : null),
    (e) => onError(e.message),
  );
}

export function subscribeRecipients(cb: (r: Recipient[]) => void, onError: (m: string) => void) {
  return onSnapshot(
    query(collection(store(), 'outreach_recipients'), orderBy('addedAt', 'desc')),
    (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Recipient, 'id'>) }))),
    (e) => onError(e.message),
  );
}

export function subscribeRuns(cb: (r: OutreachRun[]) => void, onError: (m: string) => void) {
  return onSnapshot(
    query(collection(store(), 'outreach_runs'), orderBy('at', 'desc'), limit(15)),
    (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<OutreachRun, 'id'>) }))),
    (e) => onError(e.message),
  );
}

export function saveSettings(patch: Partial<OutreachSettings>) {
  return setDoc(doc(store(), 'outreach', 'settings'), { ...patch, updatedAt: Date.now() }, { merge: true });
}

const toBase64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

/** Stores the PDF in chunks, points the settings at it, then removes the previous file's chunks. */
export async function uploadPdf(file: File, previous: Attachment | null): Promise<Attachment> {
  const db = store();
  const data = await toBase64(file);
  const fileId = `f${Date.now().toString(36)}`;
  const chunks = Math.ceil(data.length / CHUNK_CHARS);
  for (let i = 0; i < chunks; i++) {
    await setDoc(doc(db, 'outreach_file', `${fileId}_${i}`), { data: data.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS) });
  }
  const attachment: Attachment = { fileId, name: file.name.replace(/[^\w.\- ]+/g, '').trim() || 'CV.pdf', size: file.size, chunks };
  await saveSettings({ attachment });
  if (previous?.fileId) {
    const batch = writeBatch(db);
    for (let i = 0; i < previous.chunks; i++) batch.delete(doc(db, 'outreach_file', `${previous.fileId}_${i}`));
    await batch.commit().catch(() => {});
  }
  return attachment;
}

/**
 * Parses pasted lines: "email", "Name <email>", or "email, Name, Company".
 * Returns the valid new entries and how many lines were rejected.
 */
export function parseRecipients(text: string, existing: Set<string>) {
  const found = new Map<string, { email: string; name: string; company: string }>();
  let invalid = 0;
  for (const line of text.split(/\n+/).map((l) => l.trim()).filter(Boolean)) {
    const angled = line.match(/^(.*)<([^>]+)>\s*,?\s*(.*)$/);
    const [email, name, company] = angled
      ? [angled[2], angled[1].replace(/["',]/g, ''), angled[3]]
      : line.split(/\s*[,;\t]\s*/);
    const clean = (email ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(clean)) {
      invalid += 1;
      continue;
    }
    if (existing.has(clean) || found.has(clean)) continue;
    found.set(clean, { email: clean, name: (name ?? '').trim().slice(0, 80), company: (company ?? '').trim().slice(0, 120) });
  }
  return { entries: [...found.values()], invalid };
}

export async function addRecipients(entries: { email: string; name: string; company: string }[]) {
  const db = store();
  const now = Date.now();
  for (let i = 0; i < entries.length; i += 400) {
    const batch = writeBatch(db);
    entries.slice(i, i + 400).forEach((e, j) =>
      batch.set(doc(db, 'outreach_recipients', idFor(e.email)), {
        ...e,
        selected: true,
        status: 'pending',
        addedAt: now + i + j,
        attempts: 0,
        followupAttempts: 0,
      }),
    );
    await batch.commit();
  }
}

export function updateRecipient(id: string, patch: Partial<Omit<Recipient, 'id'>>) {
  return updateDoc(doc(store(), 'outreach_recipients', id), patch);
}

export async function updateMany(ids: string[], patch: Partial<Omit<Recipient, 'id'>> | 'delete') {
  const db = store();
  for (let i = 0; i < ids.length; i += 400) {
    const batch = writeBatch(db);
    for (const id of ids.slice(i, i + 400)) {
      const ref = doc(db, 'outreach_recipients', id);
      if (patch === 'delete') batch.delete(ref);
      else batch.update(ref, patch);
    }
    await batch.commit();
  }
}

export async function callOutreach(action: 'test' | 'run') {
  const token = await adminIdToken();
  if (!token) return { ok: false, error: 'Sign in again.' };
  let res: Response;
  try {
    res = await fetch('/api/outreach', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action }),
    });
  } catch {
    return { ok: false, error: "Can't reach the server. Check your connection." };
  }
  const text = await res.text();
  try {
    return JSON.parse(text) as { ok: boolean; error?: string; to?: string; sent?: number; followups?: number; failed?: number; left?: number; note?: string };
  } catch {
    // Vercel answers with a plain-text page when the function itself crashes or times out.
    const code = text.match(/FUNCTION_[A-Z_]+/)?.[0];
    return { ok: false, error: `Server error ${res.status}${code ? ` (${code})` : ''}. Check Vercel → Logs for /api/outreach.` };
  }
}
