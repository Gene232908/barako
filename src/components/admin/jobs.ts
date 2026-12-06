import { collection, deleteDoc, doc, getDoc, onSnapshot, runTransaction, setDoc, updateDoc } from 'firebase/firestore';
import { getFirebaseDb } from '../../lib/firebase';
import { adminIdToken } from './adminAuth';

// The ranked list is written by api/_lib/jobs.js (daily cron + "Refresh"); the admin's tracking and CV profile
// are written here. All of it is admin-only through firestore.rules.

export type Eligibility = 'ph' | 'worldwide' | 'restricted' | 'unknown';

export interface Job {
  id: string;
  source: string;
  title: string;
  company: string;
  location: string;
  eligibility: Eligibility;
  type: string | null;
  salary: string | null;
  url: string;
  postedAt: number;
  firstSeenAt: number;
  lastSeenAt: number;
  score: number;
  breakdown: { skills: number; title: number; location: number; seniority: number };
  matched: string[];
  missing: string[];
  flags: string[];
}

export interface SourceStatus {
  ok: boolean;
  fetchedAt: number;
  found: number;
  kept?: number;
  ms: number;
  error?: string;
  cached?: boolean;
}

export interface Skill {
  name: string;
  weight: number;
}

export interface JobProfile {
  skills: Skill[];
  exclude: string[];
  greenhouse: string[];
}

export interface JobFeed {
  refreshedAt: number;
  trigger: 'cron' | 'manual';
  profile: JobProfile;
  sources: Record<string, SourceStatus>;
  jobs: Job[];
}

// queued → filling → applied (or needs-you) are the auto-apply robot's steps (useAutoApply.ts + extension/).
export type TrackStatus =
  | 'saved'
  | 'queued'
  | 'filling'
  | 'needs-you'
  | 'applied'
  | 'interview'
  | 'offer'
  | 'rejected'
  | 'hidden';

/** What the robot did on the application form. */
export interface AutofillResult {
  at: number;
  url: string | null;
  filled: number;
  resume: boolean;
  /** Required questions it could not answer from the CV; the reason it didn't submit. */
  needs: string[];
  submitted: boolean;
  problem?: string;
}

export interface Tracked {
  id: string;
  status: TrackStatus;
  updatedAt: number;
  appliedAt?: number;
  job: Job;
  autofill?: AutofillResult;
}

export interface RobotStatus {
  lastSeenAt: number;
  current?: string | null;
  appliedToday?: number;
}

export interface RobotSettings {
  /** Master switch: the robot runs while a Jobs tab is open in the browser with the extension. */
  enabled: boolean;
  /** Submit on its own when every required field is answered from the CV. Off: fill only. */
  autoSubmit: boolean;
  /** Also pick new matches by itself, not only jobs sent with "Auto-apply". */
  autoPick: boolean;
  minScore: number;
  dailyLimit: number;
  /** Also search Indeed PH and JobStreet PH in this browser (they have no public feed) and apply there. */
  boards: boolean;
}

export const DEFAULT_ROBOT_SETTINGS: RobotSettings = { enabled: true, autoSubmit: true, autoPick: true, minScore: 70, dailyLimit: 15, boards: true };

/* Indeed PH / JobStreet PH: read by the extension in this browser, stored in jobs/harvest, ranked by the server. */
export type Board = 'Indeed' | 'JobStreet';
export interface HarvestedJob {
  sourceId: string;
  title: string;
  company: string;
  location: string;
  url: string;
  posted: string;
  salary: string;
  workType: string;
  snippet: string;
  description?: string;
  firstSeenAt?: number;
  postedSeenAt?: number;
  seenAt: number;
}
export interface Harvest {
  sites?: Partial<Record<Board, { at: number; jobs: HarvestedJob[]; problem?: string | null }>>;
}

/** The robot writes a heartbeat every 20s while it runs; older than this means it's off. */
export const ROBOT_ALIVE_MS = 60_000;

export interface JobDetail {
  description: string;
  tags: string[];
}

const store = () => {
  const db = getFirebaseDb();
  if (!db) throw new Error('Firestore is unavailable');
  return db;
};

export function subscribeFeed(cb: (feed: JobFeed | null) => void, onError: (m: string) => void) {
  return onSnapshot(
    doc(store(), 'jobs', 'feed'),
    (snap) => cb(snap.exists() ? (snap.data() as JobFeed) : null),
    (e) => onError(e.message),
  );
}

export function subscribeTracked(cb: (t: Tracked[]) => void, onError: (m: string) => void) {
  return onSnapshot(
    collection(store(), 'jobs_track'),
    (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Tracked, 'id'>) }))),
    (e) => onError(e.message),
  );
}

export function subscribeProfile(cb: (p: JobProfile | null) => void, onError: (m: string) => void) {
  return onSnapshot(
    doc(store(), 'jobs', 'profile'),
    (snap) => cb(snap.exists() ? (snap.data() as JobProfile) : null),
    (e) => onError(e.message),
  );
}

export function subscribeRobot(cb: (r: RobotStatus | null) => void, onError: (m: string) => void) {
  return onSnapshot(
    doc(store(), 'jobs', 'robot'),
    (snap) => cb(snap.exists() ? (snap.data() as RobotStatus) : null),
    (e) => onError(e.message),
  );
}

export function subscribeRobotSettings(cb: (r: RobotSettings) => void, onError: (m: string) => void) {
  return onSnapshot(
    doc(store(), 'jobs', 'robot-settings'),
    (snap) => cb({ ...DEFAULT_ROBOT_SETTINGS, ...(snap.exists() ? (snap.data() as Partial<RobotSettings>) : {}) }),
    (e) => onError(e.message),
  );
}

export function saveRobotSettings(patch: Partial<RobotSettings>) {
  return setDoc(doc(store(), 'jobs', 'robot-settings'), { ...patch, updatedAt: Date.now() }, { merge: true });
}

export async function loadHarvest(): Promise<Harvest> {
  const snap = await getDoc(doc(store(), 'jobs', 'harvest'));
  return snap.exists() ? (snap.data() as Harvest) : {};
}

/** Replaces one board's listings (the other board's stay). */
export function saveHarvest(board: Board, jobs: HarvestedJob[], at: number, problem: string | null = null) {
  return setDoc(doc(store(), 'jobs', 'harvest'), { sites: { [board]: { at, jobs, problem } } }, { merge: true });
}

// Descriptions never change once stored, so each is read at most once per session.
const details = new Map<string, Promise<JobDetail | null>>();
export function loadDetail(id: string) {
  let p = details.get(id);
  if (!p) {
    p = getDoc(doc(store(), 'jobs_detail', id)).then((s) => (s.exists() ? (s.data() as JobDetail) : null));
    p.catch(() => details.delete(id));
    details.set(id, p);
  }
  return p;
}

/** Sets the admin's status for a job (keeping a copy of the job), or clears it with null. */
export function trackJob(job: Job, status: TrackStatus | null, previous?: Tracked) {
  const ref = doc(store(), 'jobs_track', job.id);
  if (!status) return deleteDoc(ref);
  const now = Date.now();
  const applied = status === 'applied' || status === 'interview' || status === 'offer' || status === 'rejected';
  const data: Omit<Tracked, 'id'> = { status, updatedAt: now, job };
  const appliedAt = previous?.appliedAt ?? (applied ? now : undefined);
  if (appliedAt) data.appliedAt = appliedAt;
  // Keep what the robot did, unless the job is being sent back to it.
  if (previous?.autofill && status !== 'queued') data.autofill = previous.autofill;
  return setDoc(ref, data);
}

/** Takes a job for the robot (status "filling"), unless something else already has it. */
export function claimJob(job: Job, fromQueue: boolean) {
  const db = store();
  const ref = doc(db, 'jobs_track', job.id);
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists() && !(fromQueue && snap.data().status === 'queued')) return false;
    tx.set(ref, { ...(snap.exists() ? snap.data() : {}), status: 'filling', updatedAt: Date.now(), job });
    return true;
  });
}

/** Records what the robot did with a job. */
export function saveRobotResult(job: Job, status: TrackStatus, autofill: AutofillResult) {
  const now = Date.now();
  return setDoc(doc(store(), 'jobs_track', job.id), {
    status,
    updatedAt: now,
    job,
    autofill,
    ...(status === 'applied' ? { appliedAt: now } : {}),
  });
}

/** Gives a job back untouched (it'll be picked again later). */
export function releaseJob(id: string) {
  return deleteDoc(doc(store(), 'jobs_track', id));
}

/** A job left "filling" by a robot that stopped may have been sent: flag it, never retry it blindly. */
export function flagStoppedJob(t: Tracked) {
  return updateDoc(doc(store(), 'jobs_track', t.id), {
    status: 'needs-you',
    updatedAt: Date.now(),
    autofill: {
      at: Date.now(),
      url: t.autofill?.url ?? null,
      filled: t.autofill?.filled ?? 0,
      resume: t.autofill?.resume ?? false,
      needs: [],
      submitted: false,
      problem: 'The robot stopped while applying: check whether it was sent before applying again',
    },
  });
}

export function saveHeartbeat(status: RobotStatus) {
  return setDoc(doc(store(), 'jobs', 'robot'), status);
}

export function saveProfile(profile: JobProfile) {
  return setDoc(doc(store(), 'jobs', 'profile'), { ...profile, updatedAt: Date.now() });
}

export type RefreshResult = { ok: boolean; error?: string; skipped?: string; total?: number; fresh?: number; failed?: string[] };

/** 'refresh': fetch every source now. 'harvest': re-rank after new Indeed / JobStreet listings were stored. */
export async function refreshJobs(action: 'refresh' | 'harvest' = 'refresh'): Promise<RefreshResult> {
  const token = await adminIdToken();
  if (!token) return { ok: false, error: 'Sign in again.' };
  let res: Response;
  try {
    res = await fetch('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action }),
    });
  } catch {
    return { ok: false, error: "Can't reach the server. Check your connection." };
  }
  const text = await res.text();
  try {
    return JSON.parse(text) as RefreshResult;
  } catch {
    // Vercel answers with a plain-text page when the function itself crashes or times out.
    const code = text.match(/FUNCTION_[A-Z_]+/)?.[0];
    return { ok: false, error: `Server error ${res.status}${code ? ` (${code})` : ''}. Check Vercel → Logs for /api/jobs.` };
  }
}

/* ------------------------------------------------------------------------------------------- */

export { coverNote } from './coverNote';

/** Prefilled searches on boards that have no public API. Opening a search is all this does. */
export function searchLinks(keyword: string) {
  const q = encodeURIComponent(keyword);
  const slug = keyword.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return [
    { name: 'LinkedIn', note: 'Remote · past 24h', url: `https://www.linkedin.com/jobs/search/?keywords=${q}&f_WT=2&f_TPR=r86400&sortBy=DD` },
    { name: 'Indeed PH', note: 'Past 3 days', url: `https://ph.indeed.com/jobs?q=${q}&fromage=3&sort=date` },
    { name: 'OnlineJobs.ph', note: 'Remote, PH', url: `https://www.onlinejobs.ph/jobseekers/jobsearch?jobkeyword=${q}` },
    { name: 'JobStreet', note: 'Philippines', url: `https://ph.jobstreet.com/${slug}-jobs?sortmode=ListedDate` },
  ];
}
