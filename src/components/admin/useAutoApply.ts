import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  claimJob,
  coverNote,
  flagStoppedJob,
  loadHarvest,
  refreshJobs,
  releaseJob,
  saveHarvest,
  saveHeartbeat,
  saveRobotResult,
  trackJob,
  type AutofillResult,
  type Board,
  type Harvest,
  type HarvestedJob,
  type Job,
  type JobFeed,
  type RobotSettings,
  type Tracked,
  type TrackStatus,
} from './jobs';

// The auto-apply robot. It runs here, in the Jobs tab, and does the browsing through the "GW Auto-apply"
// extension (extension/), so applications go out from Gene's own browser profile, with his accounts.
// This side chooses the jobs and records results in Firestore; the extension fills and submits.

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const STALE_FILLING = 10 * MINUTE;
const SAME_COMPANY_DAYS = 30;
const JOB_TIMEOUT = 8 * MINUTE;
// After an unanswered "verify you are human", that site's jobs wait; after two in a row, half a day.
const VERIFY_COOLDOWN = 30 * MINUTE;
const VERIFY_COOLDOWN_LONG = 12 * 60 * MINUTE;
// A job board that wants Gene signed in: its jobs wait, and one is tried again after this (or when he says he signed in).
const SIGNIN_RECHECK = 15 * MINUTE;
// Indeed PH / JobStreet PH: searched in this browser every few hours, the last few days of listings kept.
const BOARDS: Board[] = ['Indeed', 'JobStreet'];
const BOARD_HOST: Record<Board, string> = { Indeed: 'ph.indeed.com', JobStreet: 'ph.jobstreet.com' };
const HARVEST_EVERY = 4 * 60 * MINUTE;
const HARVEST_KEEP = 5 * DAY;
const HARVEST_MAX = 100;
const HARVEST_TIMEOUT = 12 * MINUTE;
const SEARCHES = ['react developer', 'full stack developer', 'frontend developer', 'web developer', 'node.js developer'];
const searchUrls = (board: Board) =>
  SEARCHES.map((q) =>
    board === 'Indeed'
      ? `https://ph.indeed.com/jobs?q=${encodeURIComponent(q)}&fromage=3&sort=date`
      : `https://ph.jobstreet.com/${q.replace(/[^a-z0-9]+/g, '-')}-jobs?daterange=3&sortmode=ListedDate`,
  );

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const norm = (s: string | undefined) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};
const phDayStart = (now: number) => Date.parse(new Date(now + 8 * 3_600_000).toISOString().slice(0, 10)) - 8 * 3_600_000;

/* ------------------------------------------------------------------------------------------- */
/* Link to the extension (window messages ↔ extension/bridge.js)                                 */

export type ExtensionState = 'checking' | 'missing' | 'ready';
type Outcome = {
  status: TrackStatus | 'verify' | 'signin' | 'busy' | 'invalid' | 'lost' | 'harvested';
  result?: AutofillResult;
  host?: string;
  jobs?: Omit<HarvestedJob, 'seenAt'>[];
  problem?: string;
};
type Progress = { waiting?: string | null; reason?: 'verify' | 'signin'; submitting?: boolean };

let extState: ExtensionState = 'checking';
const extListeners = new Set<() => void>();
const pending = new Map<string, { done: (o: Outcome) => void; progress: (p: Progress) => void }>();
let listening = false;

const setExt = (s: ExtensionState) => {
  if (s === extState) return;
  extState = s;
  extListeners.forEach((l) => l());
};

function listen() {
  if (listening) return;
  listening = true;
  window.addEventListener('message', (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const msg = e.data;
    if (!msg || msg.source !== 'gw-ext') return;
    if (msg.type === 'ready') setExt('ready');
    else if (msg.type === 'progress') pending.get(msg.id)?.progress(msg);
    else if (msg.type === 'result') pending.get(msg.id)?.done(msg);
    else if (msg.type === 'disconnected') for (const p of [...pending.values()]) p.done({ status: 'lost' });
  });
  window.postMessage({ source: 'gw-page', type: 'ping' }, location.origin);
  setTimeout(() => extState === 'checking' && setExt('missing'), 1500);
}

const subscribeExt = (cb: () => void) => {
  listen();
  extListeners.add(cb);
  return () => extListeners.delete(cb);
};
const getExt = () => extState;

function sendToExtension(message: Record<string, unknown>, progress: (p: Progress) => void, timeout: number) {
  const id = crypto.randomUUID();
  return new Promise<Outcome>((resolve) => {
    const timer = setTimeout(() => done({ status: 'lost' }), timeout);
    const done = (o: Outcome) => {
      clearTimeout(timer);
      pending.delete(id);
      resolve(o);
    };
    pending.set(id, { done, progress });
    window.postMessage({ source: 'gw-page', id, ...message }, location.origin);
  });
}

const sendApply = (job: Job, allowSubmit: boolean, progress: (p: Progress) => void) =>
  sendToExtension(
    { type: 'apply', job, cover: coverNote(job), allowSubmit, cvUrl: new URL('/Gene-Wagas-CV.pdf', location.origin).href },
    progress,
    JOB_TIMEOUT,
  );

const sendHarvest = (board: Board, known: string[], progress: (p: Progress) => void) =>
  sendToExtension({ type: 'harvest', board, urls: searchUrls(board), known }, progress, HARVEST_TIMEOUT);

/* ------------------------------------------------------------------------------------------- */
/* The loop                                                                                      */

export interface RobotActivity {
  current: string | null;
  waiting: string | null;
  /** What the robot waits for on that site: Gene to pass a human check, or to sign in. */
  reason: 'verify' | 'signin';
}

/** Runs the robot while this tab is open, the extension is present and the robot is switched on. */
export function useAutoApply({ feed, tracked, settings }: { feed: JobFeed | null | undefined; tracked: Tracked[]; settings: RobotSettings }) {
  const extension = useSyncExternalStore(subscribeExt, getExt, () => 'checking' as ExtensionState);
  const [activity, setActivity] = useState<RobotActivity>({ current: null, waiting: null, reason: 'verify' });
  // Job boards waiting for Gene to sign in: the job link's host → the site to sign in to, and when to look again.
  const signinWall = useRef(new Map<string, { site: string; until: number }>());
  const [signin, setSignin] = useState<string[]>([]);
  const showSignin = useCallback(() => setSignin([...new Set([...signinWall.current.values()].map((w) => w.site))]), []);
  /** Gene says he signed in to this site: try its jobs again now. */
  const signedIn = useCallback(
    (site: string) => {
      for (const [host, w] of signinWall.current) if (w.site === site) signinWall.current.delete(host);
      showSignin();
    },
    [showSignin],
  );

  // The loop reads the latest data through this ref instead of restarting on every change.
  const live = useRef({ feed, tracked, settings });
  useLayoutEffect(() => {
    live.current = { feed, tracked, settings };
  });

  const running = extension === 'ready' && settings.enabled && feed !== undefined;

  useEffect(() => {
    if (!running) return;
    let stopped = false;
    let current: Job | null = null;
    let doing: string | null = null;
    let lastHarvest: Partial<Record<Board, number>> | null = null;
    let waiting: string | null = null;
    let reason: RobotActivity['reason'] = 'verify';
    const cooldown = new Map<string, number>();
    const misses = new Map<string, number>();

    const appliedToday = () => live.current.tracked.filter((t) => t.autofill?.submitted && t.autofill.at >= phDayStart(Date.now())).length;
    const beat = () =>
      void saveHeartbeat({
        lastSeenAt: stopped ? 0 : Date.now(),
        current: waiting
          ? reason === 'signin'
            ? `waiting for you: sign in to ${waiting} in the Auto-apply tab`
            : `waiting for you: click "Verify" on ${waiting} in the Auto-apply tab`
          : doing
            ? doing
            : current
              ? `${current.title} @ ${current.company}`
              : null,
        appliedToday: appliedToday(),
      }).catch(() => {});
    const show = () => {
      if (stopped) return;
      setActivity({ current: doing ?? (current ? `${current.title} @ ${current.company}` : null), waiting, reason });
      beat();
    };

    const walled = (url: string, now: number) => (signinWall.current.get(hostOf(url))?.until ?? 0) > now;

    const pick = (): { job: Job; fromQueue: boolean } | null => {
      const { tracked: list, feed: f, settings: s } = live.current;
      const now = Date.now();
      const available = (url: string) => (cooldown.get(hostOf(url)) ?? 0) <= now && !walled(url, now);
      const queued = list
        .filter((t) => t.status === 'queued' && available(t.job.url))
        .sort((a, b) => b.job.postedAt - a.job.postedAt || a.updatedAt - b.updatedAt)[0];
      if (queued) return { job: queued.job, fromQueue: true };
      if (!s.autoPick || appliedToday() >= s.dailyLimit) return null;
      const taken = new Set(list.map((t) => t.id));
      const busyCompanies = new Set(
        list.filter((t) => t.status !== 'saved' && t.status !== 'hidden' && t.updatedAt > now - SAME_COMPANY_DAYS * DAY).map((t) => norm(t.job?.company)),
      );
      const job = (f?.jobs ?? [])
        .filter(
          (j) =>
            !taken.has(j.id) &&
            j.score >= s.minScore &&
            (j.eligibility === 'ph' || j.eligibility === 'worldwide') &&
            !j.flags.includes('Staff+') &&
            !busyCompanies.has(norm(j.company)) &&
            available(j.url) &&
            now - j.postedAt < 7 * DAY,
        )
        .sort((a, b) => b.postedAt - a.postedAt)[0];
      return job ? { job, fromQueue: false } : null;
    };

    const onProgress = (p: Progress) => {
      if ('waiting' in p) {
        waiting = p.waiting ?? null;
        if (p.reason) reason = p.reason;
        show();
      }
    };

    /** The board due for a search, if any (each every HARVEST_EVERY, unless its site is cooling down). */
    const harvestDue = async (): Promise<Board | null> => {
      if (!live.current.settings.boards) return null;
      if (!lastHarvest) {
        const h: Harvest = await loadHarvest().catch(() => ({}));
        lastHarvest = Object.fromEntries(BOARDS.map((b) => [b, h.sites?.[b]?.at ?? 0]));
      }
      const now = Date.now();
      return BOARDS.find((b) => now - (lastHarvest?.[b] ?? 0) >= HARVEST_EVERY && !((cooldown.get(BOARD_HOST[b]) ?? 0) > now)) ?? null;
    };

    const runHarvest = async (board: Board) => {
      if (lastHarvest) lastHarvest[board] = Date.now();
      doing = `Searching ${board} for new jobs…`;
      show();
      const stored: Harvest = await loadHarvest().catch(() => ({}));
      const before = (stored.sites?.[board]?.jobs ?? []).filter((j) => Date.now() - j.seenAt < HARVEST_KEEP);
      const out = await sendHarvest(
        board,
        before.filter((j) => j.description).map((j) => j.sourceId),
        onProgress,
      );
      if (out.status === 'busy' && lastHarvest) lastHarvest[board] = Date.now() - HARVEST_EVERY + 10 * MINUTE;
      if (out.problem && out.host) cooldown.set(out.host, Date.now() + VERIFY_COOLDOWN);
      // Nothing read: keep what was there, and note why (it shows under Sources).
      if (!out.jobs?.length && out.status === 'harvested') await saveHarvest(board, before, Date.now(), out.problem ?? 'No jobs found').catch(() => {});
      if (out.jobs?.length) {
        const now = Date.now();
        const byId = new Map(before.map((j) => [j.sourceId, j]));
        for (const j of out.jobs) {
          const old = byId.get(j.sourceId);
          const posted = j.posted || old?.posted || '';
          byId.set(j.sourceId, {
            ...old, ...j,
            posted,
            description: j.description || old?.description || '',
            firstSeenAt: old?.firstSeenAt ?? old?.seenAt ?? now,
            seenAt: now,
            postedSeenAt: old && posted === old.posted ? old.postedSeenAt ?? old.seenAt : now,
          });
        }
        const jobs = [...byId.values()].sort((a, b) => b.seenAt - a.seenAt).slice(0, HARVEST_MAX);
        await saveHarvest(board, jobs, now).catch(() => {});
        // Rank them with the rest; a refresh already running picks them up instead.
        const r = await refreshJobs('harvest').catch(() => null);
        if (r?.skipped) {
          await sleep(60_000);
          await refreshJobs('harvest').catch(() => null);
        }
      }
      doing = null;
      waiting = null;
      show();
    };

    const heartbeat = window.setInterval(beat, 20_000);
    beat();

    (async () => {
      for (const t of live.current.tracked) {
        if (t.status === 'filling' && Date.now() - t.updatedAt > STALE_FILLING) await flagStoppedJob(t).catch(() => {});
      }
      while (!stopped) {
        const next = pick();
        // Jobs Gene queued himself go first; otherwise a due board search comes before new picks.
        if (!next?.fromQueue) {
          const board = await harvestDue();
          if (board) {
            await runHarvest(board);
            continue;
          }
        }
        if (!next) {
          await sleep(5_000);
          continue;
        }
        const claimed = await claimJob(next.job, next.fromQueue).catch(() => false);
        if (!claimed) {
          await sleep(1_000);
          continue;
        }
        current = next.job;
        show();
        const out = await sendApply(next.job, live.current.settings.autoSubmit, onProgress);
        const site = hostOf(next.job.url);
        const base: AutofillResult = { at: Date.now(), url: null, filled: 0, resume: false, needs: [], submitted: false };

        if (out.status === 'busy') {
          // Another Jobs tab is using the extension: hand the job back.
          await (next.fromQueue ? trackJob(next.job, 'queued') : releaseJob(next.job.id)).catch(() => {});
          await sleep(15_000);
        } else if (out.status === 'verify') {
          const missed = (misses.get(site) ?? 0) + 1;
          misses.set(site, missed);
          cooldown.set(site, Date.now() + (missed >= 2 ? VERIFY_COOLDOWN_LONG : VERIFY_COOLDOWN));
          // Not the job's fault: give it back, other sites first.
          if (next.fromQueue) await saveRobotResult(next.job, 'needs-you', out.result ?? base).catch(() => {});
          else await releaseJob(next.job.id).catch(() => {});
        } else if (out.status === 'signin') {
          // The board wants an account: hand the job back untouched and wait for Gene to sign in there.
          signinWall.current.set(site, { site: out.host || site, until: Date.now() + SIGNIN_RECHECK });
          showSignin();
          await (next.fromQueue ? trackJob(next.job, 'queued') : releaseJob(next.job.id)).catch(() => {});
        } else if (out.status === 'lost') {
          await saveRobotResult(next.job, 'needs-you', {
            ...base,
            problem: 'The extension stopped while applying: check whether it was sent before applying again',
          }).catch(() => {});
        } else if (out.status === 'invalid' || !out.result) {
          await saveRobotResult(next.job, 'needs-you', { ...base, problem: "The extension couldn't read this job" }).catch(() => {});
        } else {
          misses.delete(site);
          if (signinWall.current.delete(site)) showSignin();
          await saveRobotResult(next.job, out.status as TrackStatus, out.result).catch(() => {});
        }
        current = null;
        waiting = null;
        show();
        await sleep(3_000);
      }
    })();

    return () => {
      stopped = true;
      clearInterval(heartbeat);
      beat();
    };
  }, [running, showSignin]);

  return { extension, running, activity: running ? activity : { current: null, waiting: null, reason: 'verify' as const }, signin: running ? signin : [], signedIn };
}
