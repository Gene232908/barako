import React, { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Bookmark,
  BookmarkCheck,
  Bot,
  Check,
  Copy,
  EyeOff,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  X,
  Zap,
} from 'lucide-react';
import {
  DEFAULT_ROBOT_SETTINGS,
  ROBOT_ALIVE_MS,
  coverNote,
  loadDetail,
  refreshJobs,
  saveProfile,
  saveRobotSettings,
  searchLinks,
  subscribeFeed,
  subscribeProfile,
  subscribeRobot,
  subscribeRobotSettings,
  subscribeTracked,
  trackJob,
  type Job,
  type JobDetail,
  type JobFeed,
  type JobProfile,
  type RobotSettings,
  type RobotStatus,
  type TrackStatus,
  type Tracked,
} from './jobs';
import { Chip, Count, LiquidToggle, Segmented } from './ui';
import { useAutoApply, type ExtensionState, type RobotActivity } from './useAutoApply';
import { btnDark, btnLight, iconBtn, label, panel, textarea, type Tone } from './styles';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PAGE = 40;
const LAST_VISIT_KEY = 'gw-admin:jobs-last-visit';

const ago = (ms: number, now: number) => {
  const d = Math.max(0, now - ms);
  if (d < HOUR) return `${Math.max(1, Math.floor(d / MINUTE))}m ago`;
  if (d < DAY) return `${Math.floor(d / HOUR)}h ago`;
  const days = Math.floor(d / DAY);
  return days === 1 ? 'yesterday' : `${days}d ago`;
};

const scoreTone = (score: number): Tone => (score >= 80 ? 'green' : score >= 60 ? 'blue' : score >= 45 ? 'amber' : 'neutral');
const SCORE_RING: Record<Tone, string> = {
  green: 'bg-[#e7f6ec] text-[#16733e] ring-[#16733e]/15',
  blue: 'bg-[#e8f0fd] text-[#1d4fb8] ring-[#1d4fb8]/15',
  amber: 'bg-[#fdf3e1] text-[#8a5a12] ring-[#8a5a12]/15',
  red: 'bg-[#fdecea] text-[#8a2a22] ring-[#8a2a22]/15',
  neutral: 'bg-black/5 text-black/55 ring-black/10',
};

const ELIGIBILITY: Record<Job['eligibility'], { text: string; tone: Tone }> = {
  ph: { text: 'Open to PH', tone: 'green' },
  worldwide: { text: 'Worldwide', tone: 'green' },
  unknown: { text: 'Remote', tone: 'neutral' },
  restricted: { text: 'Region-locked', tone: 'red' },
};

const STATUS: Record<TrackStatus, { text: string; tone: Tone }> = {
  saved: { text: 'Saved', tone: 'blue' },
  queued: { text: 'Queued', tone: 'neutral' },
  filling: { text: 'Applying…', tone: 'blue' },
  'needs-you': { text: 'Needs you', tone: 'amber' },
  applied: { text: 'Applied', tone: 'blue' },
  interview: { text: 'Interview', tone: 'amber' },
  offer: { text: 'Offer', tone: 'green' },
  rejected: { text: 'Rejected', tone: 'neutral' },
  hidden: { text: 'Hidden', tone: 'neutral' },
};
const PIPELINE: TrackStatus[] = ['applied', 'interview', 'offer', 'rejected'];
const ROBOT_STEPS: TrackStatus[] = ['queued', 'filling', 'needs-you'];

type View = 'matches' | 'robot' | 'saved' | 'applied' | 'hidden';
type Reach = 'eligible' | 'all';
type Sort = 'best' | 'newest';

const selectCls =
  'h-9 rounded-full border border-black/10 bg-white pl-3.5 pr-8 text-[12px] font-semibold outline-none cursor-pointer hover:border-black/30 focus:border-black appearance-none bg-[length:10px] bg-[right_12px_center] bg-no-repeat';
const chevron = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%23000' stroke-opacity='.45' stroke-width='1.5'/%3E%3C/svg%3E")`;

const Select = <T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { id: T; label: string }[];
  ariaLabel: string;
}) => (
  <select
    aria-label={ariaLabel}
    value={value}
    onChange={(e) => onChange(e.target.value as T)}
    className={selectCls}
    style={{ backgroundImage: chevron }}
  >
    {options.map((o) => (
      <option key={o.id} value={o.id}>
        {o.label}
      </option>
    ))}
  </select>
);

/* ------------------------------------------------------------------------------------------- */

const ScoreBadge: React.FC<{ score: number; size?: 'md' | 'lg' }> = ({ score, size = 'md' }) => (
  <span
    title="Match with your CV"
    className={`shrink-0 rounded-full grid place-items-center font-bold tabular-nums tracking-[-0.03em] ring-1 ring-inset ${SCORE_RING[scoreTone(score)]} ${
      size === 'lg' ? 'w-14 h-14 text-[20px]' : 'w-11 h-11 text-[15px]'
    }`}
  >
    {score}
  </span>
);

interface RowProps {
  job: Job;
  status?: TrackStatus;
  isNew: boolean;
  now: number;
  onOpen: (job: Job) => void;
  onTrack: (job: Job, status: TrackStatus | null) => void;
}

// Memoized and skipped by the browser while off-screen (content-visibility), so long lists stay smooth.
const JobRow = memo<RowProps>(({ job, status, isNew, now, onOpen, onTrack }) => {
  const elig = ELIGIBILITY[job.eligibility];
  const saved = status === 'saved';
  return (
    <li className="[content-visibility:auto] [contain-intrinsic-size:auto_112px] group relative flex gap-3 sm:gap-4 px-4 sm:px-5 py-4 hover:bg-black/[0.018] transition-colors">
      <ScoreBadge score={job.score} />
      <div className="min-w-0 flex-1">
        <button
          type="button"
          onClick={() => onOpen(job)}
          className="text-left w-full cursor-pointer after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-black/30 focus-visible:after:rounded-xl"
        >
          <span className="flex items-center gap-2 min-w-0">
            <span className="text-[14.5px] font-bold tracking-[-0.02em] leading-snug truncate">{job.title}</span>
            {isNew && <Chip tone="green">New</Chip>}
          </span>
          <span className="mt-0.5 block text-[12.5px] text-black/55 truncate">
            <span className="font-semibold text-black/75">{job.company}</span> · {job.location}
          </span>
        </button>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <Chip tone={elig.tone}>{elig.text}</Chip>
          {status && status !== 'saved' && <Chip tone={STATUS[status].tone}>{STATUS[status].text}</Chip>}
          {job.flags
            .filter((f) => !f.endsWith(' only'))
            .map((f) => (
              <Chip key={f} tone="neutral">
                {f}
              </Chip>
            ))}
          {job.type && <span className="text-[11px] text-black/50">{job.type}</span>}
          {job.salary && <span className="text-[11px] font-semibold text-black/70">{job.salary}</span>}
          <span className="text-[11px] text-black/40">
            {ago(job.postedAt, now)} · {job.source}
          </span>
        </div>
        {job.matched.length > 0 && (
          <div className="mt-2 hidden sm:flex flex-wrap gap-1">
            {job.matched.slice(0, 5).map((s) => (
              <span key={s} className="rounded-md bg-black/[0.04] px-1.5 py-0.5 text-[10.5px] font-medium text-black/60">
                {s}
              </span>
            ))}
            {job.missing.length > 0 && <span className="px-1 py-0.5 text-[10.5px] text-black/35">+ asks for {job.missing.slice(0, 2).join(', ')}</span>}
          </div>
        )}
      </div>
      {/* Above the row's full-size button so they stay clickable. */}
      <div className="relative z-10 flex flex-col sm:flex-row items-center gap-1 self-start">
        <button
          type="button"
          onClick={() => onTrack(job, saved ? null : 'saved')}
          aria-label={saved ? 'Unsave' : 'Save'}
          title={saved ? 'Saved' : 'Save for later'}
          className={`${iconBtn} ${saved ? 'text-[#1d4fb8] bg-[#e8f0fd]' : 'text-black/35 hover:text-black hover:bg-black/5'}`}
        >
          {saved ? <BookmarkCheck className="w-4 h-4" /> : <Bookmark className="w-4 h-4" />}
        </button>
        {status !== 'hidden' && !PIPELINE.includes(status as TrackStatus) && (
          <button
            type="button"
            onClick={() => onTrack(job, 'hidden')}
            aria-label="Hide"
            title="Not interested"
            className={`${iconBtn} text-black/35 hover:text-black hover:bg-black/5 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100`}
          >
            <EyeOff className="w-4 h-4" />
          </button>
        )}
      </div>
    </li>
  );
});
JobRow.displayName = 'JobRow';

/* ------------------------------------------------------------------------------------------- */

const Drawer: React.FC<{ open: boolean; onClose: () => void; label: string; children: React.ReactNode }> = ({ open, onClose, label: name, children }) => {
  const panelRef = useRef<HTMLDivElement>(null);

  // Escape closes only the drawer: caught before the admin panel's own Escape handler.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    panelRef.current?.focus();
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  return (
    <div className={`fixed inset-0 z-[320] ${open ? '' : 'pointer-events-none'}`} aria-hidden={!open}>
      <div
        onClick={onClose}
        className={`absolute inset-0 bg-black/25 transition-opacity duration-200 ${open ? 'opacity-100' : 'opacity-0'}`}
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={name}
        tabIndex={-1}
        data-lenis-prevent
        className={`absolute right-0 top-0 h-full w-full sm:w-[min(600px,92vw)] bg-[#f6f6f4] shadow-[0_0_40px_rgba(0,0,0,0.18)] overflow-y-auto overscroll-contain outline-none transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-transform ${
          open ? 'translate-x-0' : 'translate-x-full'
        }`}
      >
        {children}
      </div>
    </div>
  );
};

const Bar: React.FC<{ name: string; value: number }> = ({ name, value }) => (
  <div>
    <div className="flex justify-between text-[11px] font-semibold text-black/55">
      <span>{name}</span>
      <span className="tabular-nums">{value}</span>
    </div>
    <div className="mt-1 h-1.5 rounded-full bg-black/6 overflow-hidden">
      <div className="h-full rounded-full bg-black origin-left" style={{ transform: `scaleX(${value / 100})` }} />
    </div>
  </div>
);

const AutoApply: React.FC<{
  job: Job;
  tracked?: Tracked;
  now: number;
  robotOnline: boolean;
  onTrack: (job: Job, status: TrackStatus | null) => void;
}> = ({ job, tracked, now, robotOnline, onTrack }) => {
  const status = tracked?.status;
  const run = tracked?.autofill;
  const offline = !robotOnline && (
    <p className="text-[11.5px] text-[#8a5a12] leading-relaxed">
      The robot is off. It runs while this Jobs tab is open in Brave with the GW Auto-apply extension; it'll
      pick this up then.
    </p>
  );

  let body: React.ReactNode;
  if (status === 'queued') {
    body = (
      <>
        <p className="text-[13px] text-black/70">Waiting for the robot. It applies as soon as it's free.</p>
        {offline}
        <button type="button" onClick={() => onTrack(job, null)} className={`${btnLight} self-start`}>
          Cancel
        </button>
      </>
    );
  } else if (status === 'filling') {
    body = <p className="text-[13px] text-black/70">Applying now: filling the form from your CV…</p>;
  } else if (run && (status === 'needs-you' || run.submitted)) {
    body = (
      <>
        {run.submitted ? (
          <p className="text-[13px] text-[#16733e] font-semibold">
            Applied automatically {ago(run.at, now)}. The site confirmed it.
          </p>
        ) : (
          <p className="text-[13px] text-[#8a5a12] font-semibold">{run.problem ?? 'Stopped before submitting.'}</p>
        )}
        <p className="text-[11.5px] text-black/50">
          Filled {run.filled} field{run.filled === 1 ? '' : 's'}
          {run.resume ? ' and attached your CV' : ''}, all from your CV.
        </p>
        {run.needs.length > 0 && (
          <div>
            <div className={label}>Needs your answer</div>
            <ul className="flex flex-col gap-1 text-[12.5px] text-black/75 list-disc pl-4">
              {run.needs.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          </div>
        )}
        {status === 'needs-you' && (
          <div className="flex flex-wrap gap-2">
            {run.url && /^https?:/.test(run.url) && (
              <a href={run.url} target="_blank" rel="noopener noreferrer" className={btnDark}>
                Open the form
                <ArrowUpRight className="w-3.5 h-3.5" />
              </a>
            )}
            <button type="button" onClick={() => onTrack(job, 'applied')} className={btnLight}>
              <Check className="w-3.5 h-3.5" />I finished it
            </button>
            {/* It may already have been sent: no retry button then, to never apply twice. */}
            {!/pressed submit|after submit|stopped while|already shows an application confirmation/i.test(run.problem ?? '') && (
              <button type="button" onClick={() => onTrack(job, 'queued')} className={btnLight}>
                Try again
              </button>
            )}
          </div>
        )}
      </>
    );
  } else if (status && PIPELINE.includes(status)) {
    return null;
  } else {
    body = (
      <>
        <p className="text-[13px] text-black/70 leading-relaxed">
          The robot opens the form, fills it from your CV, attaches your CV and submits it, but only when every
          answer comes from your CV. Anything else waits for you here.
        </p>
        {offline}
        <button type="button" onClick={() => onTrack(job, 'queued')} className={`${btnDark} self-start`}>
          <Zap className="w-3.5 h-3.5" />
          Auto-apply
        </button>
      </>
    );
  }

  return (
    <section className={`${panel} p-4 sm:p-5 gap-3`}>
      <h3 className="text-[13px] font-bold uppercase tracking-[-0.03em] flex items-center gap-2">
        <Bot className="w-4 h-4" />
        Auto-apply
      </h3>
      {body}
    </section>
  );
};

const JobDetailView: React.FC<{
  job: Job;
  tracked?: Tracked;
  now: number;
  robotOnline: boolean;
  onTrack: (job: Job, status: TrackStatus | null) => void;
  onClose: () => void;
}> = ({ job, tracked, now, robotOnline, onTrack, onClose }) => {
  const [detail, setDetail] = useState<JobDetail | null | undefined>(undefined);
  const [copied, setCopied] = useState(false);
  const note = useMemo(() => coverNote(job), [job]);
  const status = tracked?.status;
  const elig = ELIGIBILITY[job.eligibility];

  // The view is keyed by job id, so each job starts from a fresh "loading" state.
  useEffect(() => {
    let live = true;
    loadDetail(job.id)
      .then((d) => live && setDetail(d))
      .catch(() => live && setDetail(null));
    return () => {
      live = false;
    };
  }, [job.id]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(note);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <>
      <div className="sticky top-0 z-10 bg-[#f6f6f4]/95 border-b border-black/6 px-5 sm:px-7 h-14 flex items-center justify-between gap-3">
        <span className="text-[11px] font-semibold uppercase tracking-[-0.01em] text-black/45 truncate">
          {job.source} · posted {ago(job.postedAt, now)}
        </span>
        <button type="button" onClick={onClose} aria-label="Close" className={`${iconBtn} bg-black text-white hover:bg-black/80`}>
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="px-5 sm:px-7 py-6 flex flex-col gap-5">
        <div className="flex items-start gap-4">
          <ScoreBadge score={job.score} size="lg" />
          <div className="min-w-0">
            <h2 className="text-[21px] font-bold tracking-[-0.04em] leading-tight">{job.title}</h2>
            <p className="mt-1 text-[13.5px] text-black/60">
              <span className="font-semibold text-black/80">{job.company}</span> · {job.location}
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              <Chip tone={elig.tone}>{elig.text}</Chip>
              {job.flags.map((f) => (
                <Chip key={f} tone={f.endsWith(' only') ? 'red' : 'neutral'}>
                  {f}
                </Chip>
              ))}
              {job.type && <Chip tone="neutral">{job.type}</Chip>}
              {job.salary && <Chip tone="green">{job.salary}</Chip>}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <a href={job.url} target="_blank" rel="noopener noreferrer" className={btnDark}>
            Apply on {job.source}
            <ArrowUpRight className="w-3.5 h-3.5" />
          </a>
          <button type="button" onClick={() => onTrack(job, status === 'saved' ? null : 'saved')} className={btnLight}>
            {status === 'saved' ? <BookmarkCheck className="w-3.5 h-3.5" /> : <Bookmark className="w-3.5 h-3.5" />}
            {status === 'saved' ? 'Saved' : 'Save'}
          </button>
          <button type="button" onClick={() => onTrack(job, status === 'hidden' ? null : 'hidden')} className={btnLight}>
            <EyeOff className="w-3.5 h-3.5" />
            {status === 'hidden' ? 'Unhide' : 'Hide'}
          </button>
        </div>

        <AutoApply job={job} tracked={tracked} now={now} robotOnline={robotOnline} onTrack={onTrack} />

        <section className={`${panel} p-4 sm:p-5 gap-3`}>
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-[13px] font-bold uppercase tracking-[-0.03em]">Application</h3>
            {tracked?.appliedAt && <span className="text-[11px] text-black/45">Applied {ago(tracked.appliedAt, now)}</span>}
          </div>
          <Segmented<TrackStatus | 'none'>
            size="sm"
            value={status && PIPELINE.includes(status) ? status : 'none'}
            onChange={(v) => onTrack(job, v === 'none' ? null : v)}
            options={[{ id: 'none', label: 'Not yet' }, ...PIPELINE.map((s) => ({ id: s, label: STATUS[s].text }))]}
          />
          <p className="text-[11.5px] text-black/45 leading-relaxed">
            Track where it stands. Jobs you apply to yourself can be marked here too.
          </p>
        </section>

        <section className={`${panel} p-4 sm:p-5 gap-4`}>
          <h3 className="text-[13px] font-bold uppercase tracking-[-0.03em]">Why it fits</h3>
          <div className="grid grid-cols-2 gap-x-5 gap-y-3">
            <Bar name="Skills" value={job.breakdown.skills} />
            <Bar name="Job title" value={job.breakdown.title} />
            <Bar name="Can apply from PH" value={job.breakdown.location} />
            <Bar name="Level" value={job.breakdown.seniority} />
          </div>
          {job.matched.length > 0 && (
            <div>
              <div className={label}>Your skills it mentions</div>
              <div className="flex flex-wrap gap-1.5">
                {job.matched.map((s) => (
                  <Chip key={s} tone="green">
                    {s}
                  </Chip>
                ))}
              </div>
            </div>
          )}
          {job.missing.length > 0 && (
            <div>
              <div className={label}>Also asks for (not on your CV)</div>
              <div className="flex flex-wrap gap-1.5">
                {job.missing.map((s) => (
                  <Chip key={s} tone="amber">
                    {s}
                  </Chip>
                ))}
              </div>
            </div>
          )}
        </section>

        <section className={`${panel} p-4 sm:p-5 gap-3`}>
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-[13px] font-bold uppercase tracking-[-0.03em]">Cover note</h3>
            <button type="button" onClick={copy} className={btnLight}>
              {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <p className="whitespace-pre-line text-[13px] leading-relaxed text-black/75">{note}</p>
          <p className="text-[11px] text-black/40">Built from your CV. Read it over and make it yours before sending.</p>
        </section>

        <section className={`${panel} p-4 sm:p-5 gap-3`}>
          <h3 className="text-[13px] font-bold uppercase tracking-[-0.03em]">Job description</h3>
          {detail === undefined ? (
            <div className="flex flex-col gap-2">
              {[92, 100, 85, 96, 60].map((w, i) => (
                <div key={i} className="h-3.5 rounded skeleton-shimmer" style={{ width: `${w}%` }} />
              ))}
            </div>
          ) : detail ? (
            // Plain text from the server (HTML stripped there); never rendered as HTML.
            <p className="whitespace-pre-line text-[13px] leading-relaxed text-black/75 break-words">{detail.description}</p>
          ) : (
            <p className="text-[13px] text-black/45">The description isn't stored for this job. Open the listing to read it.</p>
          )}
        </section>
      </div>
    </>
  );
};

/* ------------------------------------------------------------------------------------------- */

const ProfileEditor: React.FC<{ profile: JobProfile; onClose: () => void }> = ({ profile, onClose }) => {
  const [skills, setSkills] = useState(profile.skills);
  const [adding, setAdding] = useState('');
  const [exclude, setExclude] = useState(profile.exclude.join(', '));
  const [boards, setBoards] = useState(profile.greenhouse.join(', '));
  const [state, setState] = useState<{ busy: boolean; message: string | null }>({ busy: false, message: null });

  const add = (e: React.FormEvent) => {
    e.preventDefault();
    const name = adding.trim().slice(0, 40);
    if (!name || skills.some((s) => s.name.toLowerCase() === name.toLowerCase())) return setAdding('');
    setSkills((list) => [...list, { name, weight: 2 }]);
    setAdding('');
  };
  const words = (s: string) =>
    s
      .split(/[,\n]+/)
      .map((w) => w.trim())
      .filter(Boolean);

  const save = async () => {
    setState({ busy: true, message: null });
    try {
      await saveProfile({ skills, exclude: words(exclude), greenhouse: words(boards).map((b) => b.toLowerCase()) });
      setState({ busy: true, message: 'Saved. Re-scoring jobs…' });
      const r = await refreshJobs();
      setState({ busy: false, message: r.ok ? (r.skipped ?? 'Saved and re-scored.') : `Saved. Refresh failed: ${r.error}` });
    } catch (err) {
      setState({ busy: false, message: `Couldn't save: ${(err as Error).message}` });
    }
  };

  return (
    <>
      <div className="sticky top-0 z-10 bg-[#f6f6f4]/95 border-b border-black/6 px-5 sm:px-7 h-14 flex items-center justify-between gap-3">
        <span className="text-[13px] font-bold uppercase tracking-[-0.03em]">CV profile</span>
        <button type="button" onClick={onClose} aria-label="Close" className={`${iconBtn} bg-black text-white hover:bg-black/80`}>
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="px-5 sm:px-7 py-6 flex flex-col gap-6">
        <div>
          <div className={label}>Skills · tap the dots to set how much each one counts</div>
          <div className="flex flex-wrap gap-1.5">
            {skills.map((s, i) => (
              <span key={s.name} className="inline-flex items-center gap-1.5 rounded-full border border-black/10 bg-white pl-3 pr-1 h-8 text-[12px] font-semibold">
                {s.name}
                <button
                  type="button"
                  title={`Counts ${s.weight === 3 ? 'most' : s.weight === 2 ? 'some' : 'a little'}`}
                  aria-label={`${s.name} weight ${s.weight} of 3`}
                  onClick={() => setSkills((list) => list.map((x, j) => (j === i ? { ...x, weight: (x.weight % 3) + 1 } : x)))}
                  className="flex gap-0.5 px-1 py-1.5 cursor-pointer"
                >
                  {[1, 2, 3].map((n) => (
                    <span key={n} className={`w-1.5 h-1.5 rounded-full ${n <= s.weight ? 'bg-black' : 'bg-black/15'}`} />
                  ))}
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${s.name}`}
                  onClick={() => setSkills((list) => list.filter((_, j) => j !== i))}
                  className="w-6 h-6 rounded-full grid place-items-center text-black/35 hover:text-black hover:bg-black/5 cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
          </div>
          <form onSubmit={add} className="mt-2.5 flex gap-2">
            <input
              value={adding}
              onChange={(e) => setAdding(e.target.value)}
              placeholder="Add a skill, e.g. Laravel"
              aria-label="Add a skill"
              className="flex-1 h-9 rounded-full border border-black/12 bg-white px-4 text-[13px] outline-none focus:border-black placeholder:text-black/30"
            />
            <button type="submit" disabled={!adding.trim()} className={btnLight}>
              <Plus className="w-3.5 h-3.5" />
              Add
            </button>
          </form>
        </div>

        <div>
          <label htmlFor="jobs-exclude" className={label}>
            Never show jobs with these words in the title or company
          </label>
          <textarea
            id="jobs-exclude"
            rows={2}
            value={exclude}
            onChange={(e) => setExclude(e.target.value)}
            placeholder="e.g. crypto, gambling, Some Company"
            className={textarea}
          />
        </div>

        <div>
          <label htmlFor="jobs-boards" className={label}>
            Company career pages on Greenhouse (board names)
          </label>
          <input
            id="jobs-boards"
            value={boards}
            onChange={(e) => setBoards(e.target.value)}
            placeholder="e.g. vercel, gitlab"
            className="w-full h-10 rounded-full border border-black/12 bg-white px-4 text-[13px] outline-none focus:border-black placeholder:text-black/30"
          />
          <p className="mt-1.5 text-[11px] text-black/40">
            The name in boards.greenhouse.io/<b>name</b>. Only their remote jobs are added.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <button type="button" onClick={save} disabled={state.busy || !skills.length} className={btnDark}>
            {state.busy ? 'Saving…' : 'Save & re-score'}
          </button>
          {state.message && <span className="text-[12px] text-black/55">{state.message}</span>}
        </div>
      </div>
    </>
  );
};

/* ------------------------------------------------------------------------------------------- */

const SearchElsewhere: React.FC = () => {
  const options = ['React Developer', 'Next.js Developer', 'Full Stack Developer', 'Frontend Developer', 'Web Developer', 'TypeScript Developer'];
  const [keyword, setKeyword] = useState(options[0]);
  const links = useMemo(() => searchLinks(keyword), [keyword]);
  return (
    <section className={`${panel} p-4 sm:p-5 gap-3`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13px] font-bold uppercase tracking-[-0.03em]">Search elsewhere</h3>
        <Select ariaLabel="Search for" value={keyword} onChange={setKeyword} options={options.map((o) => ({ id: o, label: o }))} />
      </div>
      <div className="grid grid-cols-2 gap-2">
        {links.map((l) => (
          <a
            key={l.name}
            href={l.url}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-xl border border-black/8 px-3 py-2.5 hover:border-black/30 transition flex items-center justify-between gap-2"
          >
            <span className="min-w-0">
              <span className="block text-[12.5px] font-bold truncate">{l.name}</span>
              <span className="block text-[10.5px] text-black/45 truncate">{l.note}</span>
            </span>
            <ArrowUpRight className="w-3.5 h-3.5 shrink-0 text-black/40" />
          </a>
        ))}
      </div>
      <p className="text-[11px] text-black/40 leading-relaxed">LinkedIn, Indeed and JobStreet have no public job feed, so these open a ready-made search.</p>
    </section>
  );
};

const Sources: React.FC<{ feed: JobFeed; now: number }> = ({ feed, now }) => (
  <section className={`${panel} p-4 sm:p-5 gap-3`}>
    <h3 className="text-[13px] font-bold uppercase tracking-[-0.03em]">Sources</h3>
    <ul className="flex flex-col gap-2">
      {Object.entries(feed.sources)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, s]) => (
          <li key={name} className="flex items-center gap-2.5 text-[12px]" title={s.error}>
            <span className={`w-2 h-2 rounded-full shrink-0 ${s.ok ? 'bg-[#1f9d55]' : 'bg-[#c0362c]'}`} />
            <span className="font-semibold">{name}</span>
            <span className="ml-auto text-black/45 tabular-nums truncate">
              {s.ok ? (s.cached ? `cached · ${ago(s.fetchedAt, now)}` : `${s.kept ?? 0} of ${s.found}`) : s.error || 'Failed'}
            </span>
          </li>
        ))}
    </ul>
    <p className="text-[11px] text-black/40 leading-relaxed">
      Jobs kept / found on the last run. Every job links back to the board it came from.
    </p>
  </section>
);

const RobotCard: React.FC<{
  extension: ExtensionState;
  running: boolean;
  activity: RobotActivity;
  robot: RobotStatus | null;
  settings: RobotSettings;
  online: boolean;
  signin: string[];
  onSignedIn: (site: string) => void;
}> = ({ extension, running, activity, robot, settings, online, signin, onSignedIn }) => {
  const set = (patch: Partial<RobotSettings>) => void saveRobotSettings(patch);
  return (
    <section className={`${panel} p-4 sm:p-5 gap-3.5`}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[13px] font-bold uppercase tracking-[-0.03em] flex items-center gap-2">
          <Bot className="w-4 h-4" />
          Auto-apply robot
        </h3>
        <span className="flex items-center gap-1.5 text-[11px] font-semibold text-black/55">
          <span className={`w-2 h-2 rounded-full ${online ? 'bg-[#1f9d55]' : 'bg-black/20'}`} />
          {online ? 'On' : 'Off'}
        </span>
      </div>

      {extension === 'missing' ? (
        <div className="rounded-xl bg-[#fdf3e1] text-[#5c3d0c] px-3.5 py-3 text-[12px] leading-relaxed">
          <p className="font-semibold">Install the extension in Brave once:</p>
          <ol className="mt-1.5 list-decimal pl-4 flex flex-col gap-0.5">
            <li>
              Open <code className="font-mono font-semibold">brave://extensions</code> and turn on Developer mode.
            </li>
            <li>
              Click Load unpacked and pick the folder <code className="font-mono font-semibold break-all">{'d:\\barako\\extension'}</code>.
            </li>
            <li>Reload this page.</li>
          </ol>
        </div>
      ) : extension === 'checking' ? (
        <p className="text-[12px] text-black/50">Looking for the extension…</p>
      ) : (
        <>
          <div className="flex items-center justify-between gap-3">
            <span className="text-[12px] font-semibold">Robot on</span>
            <LiquidToggle on={settings.enabled} onChange={(on) => set({ enabled: on })} label="Robot on" />
          </div>
          {activity.waiting ? (
            <p role="status" className="rounded-xl bg-[#fdf3e1] text-[#5c3d0c] px-3.5 py-2.5 text-[12px] font-semibold leading-relaxed">
              {activity.reason === 'signin'
                ? `${activity.waiting} wants you signed in. In the Auto-apply tab, use "Continue with Google" (or sign in); the robot goes on by itself after.`
                : `${activity.waiting} wants you to verify you're human. Click "Verify" in the Auto-apply tab.`}
            </p>
          ) : (
            <p className="text-[12px] text-black/60 leading-relaxed">
              {!running ? 'Paused.' : activity.current ? `Applying: ${activity.current}` : 'Waiting for jobs.'} ·{' '}
              {robot?.appliedToday ?? 0} of {settings.dailyLimit} today
            </p>
          )}
          {signin.length > 0 && (
            <div role="status" className="rounded-xl bg-[#fdf3e1] text-[#5c3d0c] px-3.5 py-3 text-[12px] leading-relaxed">
              <p className="font-semibold">Sign in once in Brave so the robot can apply there:</p>
              <ul className="mt-2 flex flex-col gap-1.5">
                {signin.map((site) => (
                  <li key={site} className="flex items-center justify-between gap-2">
                    <a href={`https://${site}`} target="_blank" rel="noreferrer" className="font-semibold underline underline-offset-2 truncate">
                      {site}
                    </a>
                    <button type="button" onClick={() => onSignedIn(site)} className="shrink-0 rounded-full bg-[#5c3d0c] text-white px-2.5 py-1 text-[11px] font-semibold">
                      I signed in
                    </button>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-[11px] opacity-80">Its jobs wait until then; the robot looks again every 15 minutes.</p>
            </div>
          )}
        </>
      )}

      <div className="flex items-center justify-between gap-3">
        <span className="text-[12px] font-semibold">Submit by itself</span>
        <LiquidToggle on={settings.autoSubmit} onChange={(on) => set({ autoSubmit: on })} label="Submit by itself" />
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-[12px] font-semibold">Pick new matches by itself</span>
        <LiquidToggle on={settings.autoPick} onChange={(on) => set({ autoPick: on })} label="Pick new matches by itself" />
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-[12px] font-semibold leading-snug">
          Search Indeed &amp; JobStreet
          <span className="block text-[11px] font-normal text-black/45">Every 4 hours, in your signed-in Brave</span>
        </span>
        <LiquidToggle on={settings.boards} onChange={(on) => set({ boards: on })} label="Search Indeed and JobStreet" />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Select
          ariaLabel="Minimum match to auto-apply"
          value={String(settings.minScore)}
          onChange={(v) => set({ minScore: Number(v) })}
          options={['60', '70', '80', '90'].map((v) => ({ id: v, label: `${v}+ match` }))}
        />
        <Select
          ariaLabel="Most applications a day"
          value={String(settings.dailyLimit)}
          onChange={(v) => set({ dailyLimit: Number(v) })}
          options={['5', '10', '15', '25'].map((v) => ({ id: v, label: `${v} a day` }))}
        />
      </div>
      <p className="text-[11px] text-black/40 leading-relaxed">
        Runs in your own Brave, one background tab, while this Jobs tab is open (pin it). Submits only when every
        answer comes from your CV, the form names the job, and there's no CAPTCHA or sign-in. One application per
        company a month; everything else lands in "Auto-apply" for you.
      </p>
    </section>
  );
};

/* ------------------------------------------------------------------------------------------- */

export const JobsPanel: React.FC = () => {
  const [feed, setFeed] = useState<JobFeed | null | undefined>(undefined);
  const [tracked, setTracked] = useState<Tracked[]>([]);
  const [savedProfile, setSavedProfile] = useState<JobProfile | null>(null);
  const [robot, setRobot] = useState<RobotStatus | null>(null);
  const [robotSettings, setRobotSettings] = useState<RobotSettings>(DEFAULT_ROBOT_SETTINGS);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const [view, setView] = useState<View>('matches');
  const [query, setQuery] = useState('');
  const [minScore, setMinScore] = useState('50');
  const [reach, setReach] = useState<Reach>('eligible');
  const [within, setWithin] = useState('all');
  const [source, setSource] = useState('all');
  const [sort, setSort] = useState<Sort>('newest');
  // How many rows are rendered, remembered per filter combination so any filter change starts at one page.
  const [paging, setPaging] = useState({ key: '', count: PAGE });

  // The opened job stays set while the drawer slides closed, so its content doesn't vanish mid-animation.
  const [opened, setOpened] = useState<{ job: Job; open: boolean } | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const [refresh, setRefresh] = useState<{ busy: boolean; message: string | null; bad?: boolean }>({ busy: false, message: null });

  // "New" means first seen since the previous time this tab was opened.
  const [lastVisit] = useState(() => Number(localStorage.getItem(LAST_VISIT_KEY)) || 0);
  useEffect(() => () => localStorage.setItem(LAST_VISIT_KEY, String(Date.now())), []);

  useEffect(() => {
    const offs = [
      subscribeFeed(
        (f) => {
          setFeed(f);
          setError(null);
        },
        setError,
      ),
      subscribeTracked(setTracked, setError),
      subscribeProfile(setSavedProfile, setError),
      subscribeRobot(setRobot, setError),
      subscribeRobotSettings(setRobotSettings, setError),
    ];
    return () => offs.forEach((off) => off());
  }, []);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), MINUTE);
    return () => clearInterval(id);
  }, []);

  const autoApply = useAutoApply({ feed, tracked, settings: robotSettings });

  const deferredQuery = useDeferredValue(query.trim().toLowerCase());

  const trackedById = useMemo(() => new Map(tracked.map((t) => [t.id, t])), [tracked]);

  // Lower-cased search text per job, built once per feed instead of on every keystroke.
  const haystack = useMemo(() => {
    const m = new Map<string, string>();
    for (const j of feed?.jobs ?? []) m.set(j.id, `${j.title} ${j.company} ${j.location} ${j.matched.join(' ')} ${j.type ?? ''}`.toLowerCase());
    return m;
  }, [feed]);

  const counts = useMemo(() => {
    const c = { saved: 0, robot: 0, applied: 0, hidden: 0 };
    for (const t of tracked) {
      if (t.status === 'saved') c.saved += 1;
      else if (t.status === 'hidden') c.hidden += 1;
      else if (ROBOT_STEPS.includes(t.status)) c.robot += 1;
      else c.applied += 1;
    }
    return c;
  }, [tracked]);

  const list = useMemo(() => {
    let jobs: Job[];
    if (view === 'matches') {
      const min = Number(minScore);
      const since = within === 'all' ? 0 : now - Number(within) * DAY;
      jobs = (feed?.jobs ?? []).filter((j) => {
        const t = trackedById.get(j.id);
        if (t && t.status !== 'saved') return false;
        if (j.score < min || j.postedAt < since) return false;
        if (reach === 'eligible' && j.eligibility === 'restricted') return false;
        if (source !== 'all' && j.source !== source) return false;
        return !deferredQuery || haystack.get(j.id)!.includes(deferredQuery);
      });
    } else {
      // Tracked jobs keep their copy, so they stay here after leaving the feed.
      const want = (s: TrackStatus) =>
        view === 'saved' ? s === 'saved' : view === 'hidden' ? s === 'hidden' : view === 'robot' ? ROBOT_STEPS.includes(s) : PIPELINE.includes(s);
      jobs = tracked
        .filter((t) => want(t.status))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((t) => t.job)
        .filter((j) => !deferredQuery || `${j.title} ${j.company}`.toLowerCase().includes(deferredQuery));
      return jobs;
    }
    return sort === 'best'
      ? [...jobs].sort((a, b) => b.score - a.score || b.postedAt - a.postedAt)
      : [...jobs].sort((a, b) => b.postedAt - a.postedAt || b.score - a.score);
  }, [view, feed, tracked, trackedById, haystack, minScore, within, reach, source, sort, deferredQuery, now]);

  const filterKey = [view, minScore, within, reach, source, sort, deferredQuery].join('|');
  const shown = paging.key === filterKey ? paging.count : PAGE;

  const sources = useMemo(() => [...new Set((feed?.jobs ?? []).map((j) => j.source))].sort(), [feed]);
  const onOpen = useCallback((job: Job) => setOpened({ job, open: true }), []);
  const closeJob = useCallback(() => setOpened((o) => (o ? { ...o, open: false } : o)), []);
  const closeProfile = useCallback(() => setProfileOpen(false), []);

  // Read through a ref so onTrack stays the same function and memoized rows don't all re-render.
  const trackedRef = useRef(trackedById);
  useLayoutEffect(() => {
    trackedRef.current = trackedById;
  }, [trackedById]);
  const onTrack = useCallback((job: Job, status: TrackStatus | null) => {
    trackJob(job, status, trackedRef.current.get(job.id)).catch((e: Error) => setError(e.message));
  }, []);

  const runRefresh = async () => {
    setRefresh({ busy: true, message: null });
    const r = await refreshJobs();
    if (!r.ok) return setRefresh({ busy: false, message: r.error ?? 'Refresh failed.', bad: true });
    if (r.skipped) return setRefresh({ busy: false, message: r.skipped });
    const failed = r.failed?.length ? ` · ${r.failed.join(', ')} failed` : '';
    setRefresh({ busy: false, message: `${r.total} jobs · ${r.fresh} new${failed}` });
  };

  const profile = savedProfile ?? feed?.profile ?? null;
  // On here, or in another Jobs tab (its heartbeat).
  const robotOnline = autoApply.running || (!!robot && now - robot.lastSeenAt < ROBOT_ALIVE_MS);
  const isNew = (j: Job) => lastVisit > 0 && j.firstSeenAt > lastVisit;

  return (
    <div className="flex flex-col gap-4 sm:gap-5 pt-6 sm:pt-8">
      {error && (
        <p role="alert" className="rounded-2xl bg-[#fdecea] text-[#8a2a22] text-[13px] px-4 py-3">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-[26px] sm:text-[30px] font-bold uppercase tracking-[-0.06em] leading-none">Jobs for you</h2>
          <p className="mt-1.5 text-[12.5px] text-black/50">
            {feed
              ? `${feed.jobs.length} remote developer jobs that fit your CV · updated ${ago(feed.refreshedAt, now)} · refreshes daily at 6 AM`
              : 'The latest remote developer jobs that fit your CV.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {refresh.message && (
            <span role="status" className={`text-[12px] ${refresh.bad ? 'text-[#c0362c] font-medium' : 'text-black/50'}`}>
              {refresh.message}
            </span>
          )}
          <button type="button" onClick={() => setProfileOpen(true)} disabled={!profile} className={btnLight}>
            <SlidersHorizontal className="w-3.5 h-3.5" />
            CV profile
          </button>
          <button type="button" onClick={runRefresh} disabled={refresh.busy} className={btnDark}>
            <RefreshCw className={`w-3.5 h-3.5 ${refresh.busy ? 'animate-spin' : ''}`} />
            {refresh.busy ? 'Finding jobs…' : 'Refresh'}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_300px] gap-4 sm:gap-5 items-start">
        <section className={panel}>
          <div className="flex flex-col gap-3 p-4 sm:p-5 border-b border-black/6">
            <div className="overflow-x-auto -mx-1 px-1">
              <Segmented<View>
                value={view}
                onChange={setView}
                options={[
                  { id: 'matches', label: 'Matches' },
                  { id: 'robot', label: <>Auto-apply <Count n={counts.robot} /></> },
                  { id: 'saved', label: <>Saved <Count n={counts.saved} /></> },
                  { id: 'applied', label: <>Applied <Count n={counts.applied} /></> },
                  { id: 'hidden', label: <>Hidden <Count n={counts.hidden} /></> },
                ]}
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="relative flex-1 min-w-[180px]">
                <span className="sr-only">Search jobs</span>
                <Search className="w-3.5 h-3.5 absolute left-3.5 top-1/2 -translate-y-1/2 text-black/35 pointer-events-none" />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search title, company, skill"
                  className="w-full h-9 rounded-full border border-black/10 bg-white pl-9 pr-3.5 text-[13px] outline-none focus:border-black placeholder:text-black/35"
                />
              </label>
              {view === 'matches' && (
                <>
                  <Select
                    ariaLabel="Minimum match"
                    value={minScore}
                    onChange={setMinScore}
                    options={[
                      { id: '0', label: 'Any match' },
                      { id: '50', label: '50+ match' },
                      { id: '65', label: '65+ match' },
                      { id: '80', label: '80+ match' },
                    ]}
                  />
                  <Select<Reach>
                    ariaLabel="Who can apply"
                    value={reach}
                    onChange={setReach}
                    options={[
                      { id: 'eligible', label: 'Can apply from PH' },
                      { id: 'all', label: 'All locations' },
                    ]}
                  />
                  <Select
                    ariaLabel="Posted"
                    value={within}
                    onChange={setWithin}
                    options={[
                      { id: 'all', label: 'Any time' },
                      { id: '1', label: 'Last 24 hours' },
                      { id: '3', label: 'Last 3 days' },
                      { id: '7', label: 'Last 7 days' },
                    ]}
                  />
                  <Select
                    ariaLabel="Source"
                    value={source}
                    onChange={setSource}
                    options={[{ id: 'all', label: 'All sources' }, ...sources.map((s) => ({ id: s, label: s }))]}
                  />
                  <Select<Sort>
                    ariaLabel="Sort"
                    value={sort}
                    onChange={setSort}
                    options={[
                      { id: 'best', label: 'Best match' },
                      { id: 'newest', label: 'Newest' },
                    ]}
                  />
                </>
              )}
            </div>
          </div>

          {feed === undefined ? (
            <ul className="flex flex-col">
              {Array.from({ length: 6 }, (_, i) => (
                <li key={i} className="flex gap-4 px-4 sm:px-5 py-4">
                  <div className="w-11 h-11 rounded-full skeleton-shimmer" />
                  <div className="flex-1 flex flex-col gap-2 pt-1">
                    <div className="h-3.5 w-2/3 rounded skeleton-shimmer" />
                    <div className="h-3 w-1/2 rounded skeleton-shimmer" />
                  </div>
                </li>
              ))}
            </ul>
          ) : list.length === 0 ? (
            <div className="py-16 px-6 text-center">
              <p className="text-[14px] font-semibold">
                {!feed && view === 'matches'
                  ? 'No jobs fetched yet.'
                  : view === 'matches'
                    ? 'No jobs match these filters.'
                    : view === 'robot'
                      ? 'Nothing waiting on the robot or on you.'
                      : `Nothing ${view === 'applied' ? 'applied to' : view} yet.`}
              </p>
              <p className="mt-1 text-[12.5px] text-black/45">
                {!feed && view === 'matches'
                  ? 'Click Refresh to pull the latest developer jobs.'
                  : view === 'matches'
                    ? 'Try a lower match score or "All locations".'
                    : 'Open a job to save it or mark it applied.'}
              </p>
            </div>
          ) : (
            <>
              <ul className="flex flex-col divide-y divide-black/6">
                {list.slice(0, shown).map((j) => (
                  <JobRow key={j.id} job={j} status={trackedById.get(j.id)?.status} isNew={isNew(j)} now={now} onOpen={onOpen} onTrack={onTrack} />
                ))}
              </ul>
              <div className="flex items-center justify-between gap-3 px-4 sm:px-5 py-3 border-t border-black/6">
                <span className="text-[11.5px] text-black/45 tabular-nums">
                  {Math.min(shown, list.length)} of {list.length}
                </span>
                {shown < list.length && (
                  <button type="button" onClick={() => setPaging({ key: filterKey, count: shown + PAGE * 2 })} className={btnLight}>
                    Show more
                  </button>
                )}
              </div>
            </>
          )}
        </section>

        <aside className="flex flex-col gap-4 sm:gap-5 lg:sticky lg:top-20">
          <RobotCard
            extension={autoApply.extension}
            running={autoApply.running}
            activity={autoApply.activity}
            robot={robot}
            settings={robotSettings}
            online={robotOnline}
            signin={autoApply.signin}
            onSignedIn={autoApply.signedIn}
          />
          <SearchElsewhere />
          {feed && <Sources feed={feed} now={now} />}
        </aside>
      </div>

      <Drawer open={!!opened?.open} onClose={closeJob} label="Job details">
        {opened && (
          <JobDetailView
            key={opened.job.id}
            job={opened.job}
            tracked={trackedById.get(opened.job.id)}
            now={now}
            robotOnline={robotOnline}
            onTrack={onTrack}
            onClose={closeJob}
          />
        )}
      </Drawer>
      <Drawer open={profileOpen} onClose={closeProfile} label="CV profile">
        {profileOpen && profile && <ProfileEditor profile={profile} onClose={closeProfile} />}
      </Drawer>
    </div>
  );
};

export default JobsPanel;
