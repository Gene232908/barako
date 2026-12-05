import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  FileText,
  MailCheck,
  Maximize2,
  Minimize2,
  Minus,
  Paperclip,
  Pencil,
  Reply,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import {
  DEFAULT_SETTINGS,
  MAX_PDF_BYTES,
  addRecipients,
  callOutreach,
  parseRecipients,
  saveSettings,
  subscribeRecipients,
  subscribeRuns,
  subscribeSettings,
  updateMany,
  updateRecipient,
  uploadPdf,
  type OutreachRun,
  type OutreachSettings,
  type Recipient,
} from './outreach';

const STUCK_AFTER = 10 * 60_000;
const MAX_ATTEMPTS = 3;

const textarea =
  'w-full rounded-xl border border-black/12 bg-white px-3.5 py-3 text-[14px] leading-relaxed outline-none transition focus:border-black placeholder:text-black/30 resize-none';
const label = 'block text-[11px] font-semibold uppercase tracking-[-0.01em] text-black/50 mb-1.5';
const btn =
  'h-9 px-4 rounded-full text-[12px] font-semibold uppercase tracking-[-0.02em] transition cursor-pointer disabled:opacity-40 disabled:cursor-default inline-flex items-center justify-center gap-1.5 whitespace-nowrap';
const btnDark = `${btn} bg-black text-white hover:bg-black/85`;
const btnLight = `${btn} border border-black/10 bg-white hover:border-black/30`;
const iconBtn = 'w-8 h-8 shrink-0 rounded-full grid place-items-center transition cursor-pointer';
const panel = 'min-w-0 rounded-2xl border border-black/7 bg-white flex flex-col';

const kb = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`);
const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/* ------------------------------------------------------------------------------------------- */

const LiquidToggle: React.FC<{ on: boolean; disabled?: boolean; onChange: (on: boolean) => void; label: string }> = ({
  on,
  disabled,
  onChange,
  label: text,
}) => {
  const [pressed, setPressed] = useState(false);
  const [moving, setMoving] = useState<'left' | 'right' | null>(null);
  const [flips, setFlips] = useState(0);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  // Release on the window too: the pointer can leave the small switch before the button sees pointerup.
  useEffect(() => {
    if (!pressed) return;
    const up = () => setPressed(false);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, [pressed]);

  const flip = () => {
    if (disabled) return;
    setMoving(on ? 'left' : 'right');
    setFlips((n) => n + 1);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMoving(null), 600);
    onChange(!on);
  };
  const release = () => setPressed(false);

  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={text}
      disabled={disabled}
      onClick={flip}
      onPointerDown={() => !disabled && setPressed(true)}
      onPointerUp={release}
      onPointerLeave={release}
      onPointerCancel={release}
      data-on={on}
      data-glass={pressed || moving !== null}
      data-moving={moving ?? undefined}
      className="liquid-toggle"
    >
      <span className="liquid-toggle__knob">
        {/* Keyed so the stretch animation restarts on every flip. */}
        <span key={flips} className="liquid-toggle__bubble" />
      </span>
    </button>
  );
};

type Tone = 'neutral' | 'green' | 'blue' | 'red' | 'amber';
const TONES: Record<Tone, string> = {
  neutral: 'bg-black/5 text-black/55',
  green: 'bg-[#e7f6ec] text-[#16733e]',
  blue: 'bg-[#e8f0fd] text-[#1d4fb8]',
  red: 'bg-[#fdecea] text-[#8a2a22]',
  amber: 'bg-[#fdf3e1] text-[#8a5a12]',
};
const Chip: React.FC<{ tone: Tone; children: React.ReactNode; title?: string }> = ({ tone, children, title }) => (
  <span title={title} className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase whitespace-nowrap ${TONES[tone]}`}>
    {children}
  </span>
);

const Segmented = <T extends string>({
  value,
  options,
  onChange,
  size = 'md',
}: {
  value: T;
  options: { id: T; label: React.ReactNode }[];
  onChange: (v: T) => void;
  size?: 'md' | 'sm';
}) => (
  <div role="tablist" className="inline-flex items-center rounded-full bg-black/5 p-0.5">
    {options.map((o) => (
      <button
        key={o.id}
        type="button"
        role="tab"
        aria-selected={value === o.id}
        onClick={() => onChange(o.id)}
        className={`rounded-full font-semibold uppercase tracking-[-0.02em] transition cursor-pointer inline-flex items-center gap-1.5 ${
          size === 'md' ? 'h-8 px-3.5 text-[12px]' : 'h-7 px-2.5 text-[10.5px]'
        } ${value === o.id ? 'bg-white text-black shadow-[0_1px_3px_rgba(0,0,0,0.12)]' : 'text-black/50 hover:text-black'}`}
      >
        {o.label}
      </button>
    ))}
  </div>
);

const Count: React.FC<{ n: number }> = ({ n }) => <span className="tabular-nums text-black/40 font-medium">{n}</span>;

/* ------------------------------------------------------------------------------------------- */

const isQueued = (r: Recipient) => r.selected && (r.status === 'pending' || (r.status === 'failed' && !r.sentAt && (r.attempts ?? 0) < MAX_ATTEMPTS));

const followupDue = (r: Recipient, s: OutreachSettings, now: number) =>
  r.selected &&
  r.status === 'sent' &&
  !!r.sentAt &&
  !!s.followupBody.trim() &&
  s.followupDays > 0 &&
  (r.followupAttempts ?? 0) < MAX_ATTEMPTS &&
  now >= followupDate(r.sentAt, s.followupDays);

// Same rule as the server: due on the Nth calendar day after sending, in Philippine time.
const PH_OFFSET = 8 * 3_600_000;
const followupDate = (sentAt: number, days: number) => {
  const d = new Date(sentAt + PH_OFFSET);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days) - PH_OFFSET;
};

const statusOf = (r: Recipient, s: OutreachSettings, now: number): { tone: Tone; text: string; title?: string } => {
  if (r.sendingAt && now - r.sendingAt > STUCK_AFTER)
    return { tone: 'amber', text: 'Interrupted', title: 'A run stopped while sending. Check your Gmail Sent folder, then Retry or Mark sent.' };
  if (r.sendingAt) return { tone: 'amber', text: 'Sending…' };
  switch (r.status) {
    case 'pending':
      return r.selected ? { tone: 'neutral', text: 'Queued' } : { tone: 'neutral', text: 'Paused' };
    case 'failed':
      return { tone: 'red', text: (r.attempts ?? 0) >= MAX_ATTEMPTS ? 'Failed · stopped' : 'Failed · will retry', title: r.lastError ?? undefined };
    case 'sent': {
      if (!s.followupBody.trim() || s.followupDays <= 0) return { tone: 'green', text: `Sent ${day(r.sentAt!)}` };
      const due = followupDate(r.sentAt!, s.followupDays);
      return {
        tone: 'green',
        text: due <= now ? `Sent ${day(r.sentAt!)} · follow-up due` : `Sent ${day(r.sentAt!)} · follow-up ${day(due)}, 1 PM`,
        title: r.lastError ? `Follow-up error: ${r.lastError}` : undefined,
      };
    }
    case 'followed-up':
      return { tone: 'blue', text: `Followed up ${day(r.followupAt!)}` };
    case 'replied':
      return { tone: 'blue', text: 'Replied · no follow-up', title: 'You marked this employer as replied, so the follow-up is skipped.' };
    case 'opted-out':
      return { tone: 'neutral', text: 'Opted out' };
  }
};

/** "today" or "tomorrow", for the next 1 PM in Philippine time. */
const nextRunDay = (now: number) => (new Date(now + 8 * 3_600_000).getUTCHours() < 13 ? 'today' : 'tomorrow');

type View = 'employers' | 'history';
type ComposeMode = 'closed' | 'open' | 'min' | 'full';

const gIcon = 'w-9 h-9 shrink-0 rounded-full grid place-items-center text-[#444746] transition cursor-pointer hover:bg-black/6 disabled:opacity-35 disabled:cursor-default';
const gRow = 'mx-4 min-h-10 flex items-center gap-3 border-b border-black/8 text-[14px]';

interface ComposeProps {
  mode: ComposeMode;
  setMode: (m: ComposeMode) => void;
  draft: OutreachSettings;
  setDraft: (d: OutreachSettings) => void;
  dirty: boolean;
  busy: Busy;
  attachment: OutreachSettings['attachment'];
  ticked: number;
  onSave: () => void;
  onTest: () => void;
  onPickPdf: (f: File | undefined) => void;
  onDiscard: () => void;
}

/** Gmail-style compose window: docked bottom-right, minimizable, or expanded into a wide modal. */
const ComposeWindow: React.FC<ComposeProps> = ({ mode, setMode, draft, setDraft, dirty, busy, attachment, ticked, onSave, onTest, onPickPdf, onDiscard }) => {
  const [showFollowup, setShowFollowup] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const subjectInput = useRef<HTMLInputElement>(null);
  const opened = mode === 'open' || mode === 'full';

  useEffect(() => {
    if (opened && !draft.subject) subjectInput.current?.focus();
    // Only when the window opens, not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened]);

  if (mode === 'closed') return null;

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      // Keep the admin panel's own Escape-to-close from firing while composing.
      e.stopPropagation();
      setMode(mode === 'full' ? 'open' : 'min');
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (dirty && !busy) onSave();
    }
  };

  const frame =
    mode === 'full'
      ? 'left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[min(1080px,calc(100vw-2rem))] h-[min(880px,calc(100dvh-3rem))] rounded-2xl'
      : mode === 'min'
        ? 'bottom-0 right-2 sm:right-6 w-[min(320px,calc(100vw-1rem))] rounded-t-xl'
        : 'bottom-0 right-2 sm:right-6 w-[min(580px,calc(100vw-1rem))] h-[min(640px,calc(100dvh-4.5rem))] rounded-t-2xl';

  const title = draft.subject.trim() || 'New Message';

  return (
    <>
      {mode === 'full' && <div className="fixed inset-0 z-30 bg-black/45 admin-fade" onClick={() => setMode('open')} />}
      <div
        key={mode}
        role="dialog"
        aria-label="Compose email"
        onKeyDown={onKeyDown}
        className={`compose-in fixed z-40 flex flex-col overflow-hidden bg-white shadow-[0_8px_10px_1px_rgba(0,0,0,0.14),0_3px_14px_2px_rgba(0,0,0,0.12)] ${frame}`}
      >
        <header
          onClick={() => mode === 'min' && setMode('open')}
          className={`h-10 shrink-0 flex items-center gap-1 pl-4 pr-2 bg-[#f2f6fc] ${mode === 'min' ? 'cursor-pointer' : ''}`}
        >
          <span className="text-[14px] font-medium text-[#041e49] truncate flex-1">
            {title}
            {dirty && <span className="ml-2 text-[11px] font-normal text-[#8a5a12]">unsaved</span>}
          </span>
          <button
            type="button"
            aria-label={mode === 'min' ? 'Restore' : 'Minimize'}
            title={mode === 'min' ? 'Restore' : 'Minimize'}
            onClick={(e) => {
              e.stopPropagation();
              setMode(mode === 'min' ? 'open' : 'min');
            }}
            className="w-7 h-7 rounded grid place-items-center text-[#444746] hover:bg-black/8 cursor-pointer"
          >
            <Minus className="w-4 h-4" />
          </button>
          <button
            type="button"
            aria-label={mode === 'full' ? 'Exit full screen' : 'Full screen'}
            title={mode === 'full' ? 'Exit full screen' : 'Full screen'}
            onClick={(e) => {
              e.stopPropagation();
              setMode(mode === 'full' ? 'open' : 'full');
            }}
            className="w-7 h-7 rounded grid place-items-center text-[#444746] hover:bg-black/8 cursor-pointer"
          >
            {mode === 'full' ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            aria-label="Close"
            title={dirty ? 'Close (your changes stay here until you save or discard)' : 'Close'}
            onClick={(e) => {
              e.stopPropagation();
              setMode('closed');
            }}
            className="w-7 h-7 rounded grid place-items-center text-[#444746] hover:bg-black/8 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        {mode !== 'min' && (
          <>
            <div className={gRow}>
              <span className="text-black/55 w-14 shrink-0">To</span>
              <span className="inline-flex items-center gap-1.5 rounded-full bg-[#e8f0fe] text-[#0b57d0] px-2.5 py-0.5 text-[12.5px] font-medium">
                <Users className="w-3.5 h-3.5" />
                {ticked ? `${plural(ticked, 'ticked employer')}` : 'No employers ticked'}
              </span>
              <span className="ml-auto text-[11.5px] text-black/40 hidden sm:inline">each gets their own email, once</span>
            </div>
            <div className={gRow}>
              <label htmlFor="c-from" className="text-black/55 w-14 shrink-0">
                From
              </label>
              <input
                id="c-from"
                value={draft.fromName}
                onChange={(e) => setDraft({ ...draft, fromName: e.target.value })}
                placeholder="Your name"
                className="flex-1 min-w-0 h-10 outline-none bg-transparent"
              />
            </div>
            <div className={gRow}>
              <input
                ref={subjectInput}
                aria-label="Subject"
                maxLength={200}
                value={draft.subject}
                onChange={(e) => setDraft({ ...draft, subject: e.target.value })}
                placeholder="Subject"
                className="flex-1 min-w-0 h-10 outline-none bg-transparent"
              />
            </div>

            <textarea
              aria-label="Message"
              value={draft.body}
              onChange={(e) => setDraft({ ...draft, body: e.target.value })}
              placeholder="Write your message"
              className="flex-1 min-h-24 w-full px-4 py-3 text-[14px] leading-relaxed outline-none resize-none"
            />

            <div className="px-4 pb-2 flex flex-col gap-2 shrink-0">
              {attachment && (
                <button
                  type="button"
                  onClick={() => fileInput.current?.click()}
                  title="Replace PDF"
                  className="self-start max-w-full flex items-center gap-2 rounded-lg bg-[#f5f5f5] hover:bg-[#ececec] px-3 py-2 text-[13px] cursor-pointer"
                >
                  <FileText className="w-4 h-4 text-[#c5221f] shrink-0" />
                  <span className="font-semibold text-[#0b57d0] truncate">{attachment.name}</span>
                  <span className="text-black/45 shrink-0">({kb(attachment.size)})</span>
                </button>
              )}

              {showFollowup && (
                <div className="rounded-xl border border-black/10 p-3">
                  <div className="flex items-center gap-2 text-[12px] text-black/60 mb-2">
                    <Reply className="w-3.5 h-3.5" />
                    Follow-up after
                    <input
                      type="number"
                      min={1}
                      max={60}
                      aria-label="Days before the follow-up"
                      value={draft.followupDays}
                      onChange={(e) => setDraft({ ...draft, followupDays: Number(e.target.value) })}
                      className="w-12 h-7 rounded-md border border-black/12 text-center text-[12px] text-black outline-none focus:border-[#0b57d0]"
                    />
                    days · same thread, no PDF
                  </div>
                  <textarea
                    aria-label="Follow-up message"
                    value={draft.followupBody}
                    onChange={(e) => setDraft({ ...draft, followupBody: e.target.value })}
                    placeholder="Leave empty to send no follow-up."
                    className={`w-full ${mode === 'full' ? 'h-36' : 'h-24'} text-[13.5px] leading-relaxed outline-none resize-none`}
                  />
                </div>
              )}

              <div className="flex items-center gap-2.5 rounded-full bg-[#f0f4f9] px-4 h-9 text-[12.5px] text-[#444746]">
                <Sparkles className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">
                  <code className="font-semibold">{'{name}'}</code> and <code className="font-semibold">{'{company}'}</code> are filled in for each
                  employer
                </span>
              </div>
            </div>

            <footer className="shrink-0 flex items-center gap-1 px-3 sm:px-4 pt-1 pb-3">
              <button
                type="button"
                onClick={onSave}
                disabled={!!busy || !dirty}
                className="h-9 px-6 mr-2 rounded-full bg-[#0b57d0] text-white text-[14px] font-medium hover:bg-[#0a4fbd] hover:shadow-[0_1px_3px_rgba(0,0,0,0.3)] transition cursor-pointer disabled:bg-[#0b57d0]/45 disabled:cursor-default inline-flex items-center gap-1.5"
              >
                {busy === 'save' ? 'Saving…' : dirty ? 'Save' : (
                  <>
                    Saved <Check className="w-4 h-4" />
                  </>
                )}
              </button>
              <input
                ref={fileInput}
                type="file"
                accept="application/pdf,.pdf"
                className="hidden"
                onChange={(e) => {
                  onPickPdf(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                onClick={() => fileInput.current?.click()}
                disabled={!!busy}
                aria-label={attachment ? 'Replace PDF' : 'Attach PDF'}
                title={busy === 'upload' ? 'Uploading…' : attachment ? 'Replace PDF' : 'Attach PDF'}
                className={`${gIcon} ${!attachment ? 'text-[#0b57d0] bg-[#d3e3fd] hover:bg-[#c2d7fb]' : ''}`}
              >
                <Paperclip className={`w-4.5 h-4.5 ${busy === 'upload' ? 'animate-pulse' : ''}`} />
              </button>
              <button
                type="button"
                onClick={() => setShowFollowup((v) => !v)}
                aria-pressed={showFollowup}
                aria-label="Follow-up"
                title="Follow-up email"
                className={`${gIcon} relative ${showFollowup ? 'bg-[#d3e3fd] text-[#0b57d0] hover:bg-[#c2d7fb]' : ''}`}
              >
                <Reply className="w-4.5 h-4.5" />
                {!showFollowup && draft.followupBody.trim() && <span className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full bg-[#0b57d0]" />}
              </button>
              <button type="button" onClick={onTest} disabled={!!busy} aria-label="Send test to me" title="Send a test to your own inbox" className={gIcon}>
                <MailCheck className={`w-4.5 h-4.5 ${busy === 'test' ? 'animate-pulse' : ''}`} />
              </button>
              <button
                type="button"
                onClick={onDiscard}
                disabled={!dirty || !!busy}
                aria-label="Discard changes"
                title="Discard unsaved changes"
                className={`${gIcon} ml-auto`}
              >
                <Trash2 className="w-4.5 h-4.5" />
              </button>
            </footer>
          </>
        )}
      </div>
    </>
  );
};
type Filter = 'all' | 'queued' | 'sent' | 'issues';
type Busy = null | 'save' | 'upload' | 'add' | 'test' | 'run' | 'toggle';

/* ------------------------------------------------------------------------------------------- */

export const OutreachPanel: React.FC = () => {
  const [saved, setSaved] = useState<OutreachSettings | null | undefined>(undefined);
  const [draft, setDraft] = useState<OutreachSettings>(DEFAULT_SETTINGS);
  const [recipients, setRecipients] = useState<Recipient[] | null>(null);
  const [runs, setRuns] = useState<OutreachRun[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ tone: 'ok' | 'err'; text: string; id: number } | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [view, setView] = useState<View>('employers');
  const [compose, setCompose] = useState<ComposeMode>('closed');
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');
  const [paste, setPaste] = useState('');
  const [armed, setArmed] = useState(false);
  const [pendingEnabled, setPendingEnabled] = useState<boolean | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const loadedOnce = useRef(false);

  useEffect(() => {
    const offs = [
      subscribeSettings((s) => {
        setSaved(s);
        // Fill the form from the database once; after that, keep unsaved edits.
        if (!loadedOnce.current) {
          loadedOnce.current = true;
          if (s) setDraft(s);
        }
      }, setLoadError),
      subscribeRecipients(setRecipients, setLoadError),
      subscribeRuns(setRuns, setLoadError),
    ];
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      offs.forEach((off) => off());
      clearInterval(id);
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), toast.tone === 'ok' ? 4500 : 8000);
    return () => clearTimeout(id);
  }, [toast]);

  useEffect(() => {
    if (!armed) return;
    const id = window.setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(id);
  }, [armed]);

  const base = saved ?? DEFAULT_SETTINGS;
  const dirty = saved === null || (['fromName', 'subject', 'body', 'followupBody', 'followupDays'] as const).some((k) => draft[k] !== base[k]);
  const attachment = saved?.attachment ?? null;
  const enabled = pendingEnabled ?? !!saved?.enabled;
  const list = useMemo(() => recipients ?? [], [recipients]);

  const counts = useMemo(() => {
    const c = { ticked: 0, queued: 0, followupsDue: 0, sent: 0, issues: 0 };
    for (const r of list) {
      if (r.selected) c.ticked += 1;
      if (isQueued(r)) c.queued += 1;
      if (followupDue(r, base, now)) c.followupsDue += 1;
      if (r.sentAt) c.sent += 1;
      if (r.status === 'failed' || (r.sendingAt && now - r.sendingAt > STUCK_AFTER)) c.issues += 1;
    }
    return c;
  }, [list, base, now]);
  const dueNow = counts.queued + counts.followupsDue;

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return list.filter((r) => {
      if (filter === 'queued' && !isQueued(r)) return false;
      if (filter === 'sent' && !r.sentAt) return false;
      if (filter === 'issues' && !(r.status === 'failed' || (r.sendingAt && now - r.sendingAt > STUCK_AFTER))) return false;
      return !q || `${r.email} ${r.name} ${r.company}`.toLowerCase().includes(q);
    });
  }, [list, filter, search, now]);

  const visibleTicked = visible.filter((r) => r.selected).length;
  const allTicked = visible.length > 0 && visibleTicked === visible.length;
  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = visibleTicked > 0 && !allTicked;
  }, [visibleTicked, allTicked]);

  const flash = (tone: 'ok' | 'err', text: string) => setToast({ tone, text, id: Date.now() });
  const fail = (e: unknown) => flash('err', (e as Error)?.message || 'Something went wrong.');

  const run = async (kind: NonNullable<Busy>, fn: () => Promise<unknown>) => {
    setBusy(kind);
    try {
      await fn();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  };

  const save = () =>
    run('save', async () => {
      if (!draft.subject.trim() || !draft.body.trim()) return flash('err', 'Subject and message are required.');
      await saveSettings({
        fromName: draft.fromName.trim(),
        subject: draft.subject.replace(/\s+/g, ' ').trim(),
        body: draft.body.trim(),
        followupBody: draft.followupBody.trim(),
        followupDays: Math.max(1, Math.min(60, Math.round(Number(draft.followupDays) || 5))),
        ...(saved ? {} : { enabled: false, attachment: null }),
      });
      flash('ok', 'Saved. The next send uses this version.');
    });

  const pickPdf = (file: File | undefined) => {
    if (!file) return;
    if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) return flash('err', 'Choose a PDF file.');
    if (file.size > MAX_PDF_BYTES) return flash('err', `That PDF is ${kb(file.size)}. Keep it under ${kb(MAX_PDF_BYTES)}.`);
    run('upload', async () => {
      await uploadPdf(file, attachment);
      flash('ok', `${file.name} attached.`);
    });
  };

  const setEnabled = (on: boolean) => {
    if (busy === 'toggle') return;
    if (on &&(!saved || !saved.subject || !saved.body || !attachment)) {
      setCompose('open');
      return flash('err', !attachment && saved?.subject ? 'Attach your PDF first.' : 'Write and save your email first.');
    }
    setPendingEnabled(on);
    run('toggle', async () => {
      await saveSettings({ enabled: on });
      flash('ok', on ? `Automation on. Next send ${nextRunDay(Date.now())} between 1 and 2 PM.` : 'Automation off. Nothing will be sent.');
    }).finally(() => setPendingEnabled(null));
  };

  const add = () =>
    run('add', async () => {
      const { entries, invalid } = parseRecipients(paste, new Set(list.map((r) => r.email)));
      if (!entries.length) return flash('err', invalid ? `No valid new emails (${plural(invalid, 'invalid line')}).` : 'Those emails are already on the list.');
      await addRecipients(entries);
      setPaste('');
      setFilter('all');
      flash('ok', `Added ${plural(entries.length, 'email')}${invalid ? `, skipped ${plural(invalid, 'invalid line')}` : ''}.`);
    });

  const test = () =>
    run('test', async () => {
      if (dirty) return flash('err', 'Save your changes first. The test sends the saved version.');
      const res = await callOutreach('test');
      if (res.ok) flash('ok', `Test sent to ${res.to}. Check the inbox and the spam folder.`);
      else flash('err', res.error || 'Test failed.');
    });

  const sendNow = () => {
    if (dirty) return flash('err', 'Save your changes first.');
    if (!armed) return setArmed(true);
    setArmed(false);
    run('run', async () => {
      const res = await callOutreach('run');
      if (!res.ok) return flash('err', res.error || 'Send failed.');
      if (res.note) return flash('ok', res.note);
      flash(
        res.failed ? 'err' : 'ok',
        `Sent ${res.sent ?? 0} new, ${plural(res.followups ?? 0, 'follow-up')}${res.failed ? `, ${res.failed} failed` : ''}${
          res.left ? `. ${res.left} left for the next run.` : '.'
        }`,
      );
    });
  };

  const toggleAll = () => updateMany(visible.map((r) => r.id), { selected: !allTicked }).catch(fail);

  if (saved === undefined || recipients === null) {
    return loadError ? (
      <p role="alert" className="mt-8 rounded-2xl bg-[#fdecea] text-[#8a2a22] text-[13px] px-4 py-3">
        Couldn't load outreach: {loadError}
      </p>
    ) : (
      <p className="py-24 text-center text-[13px] text-black/45">Loading…</p>
    );
  }

  return (
    <div className="flex flex-col gap-3 pt-4 sm:pt-5 lg:h-[calc(100dvh-5.5rem)]">
      {/* Control bar */}
      <section className="rounded-2xl border border-black/7 bg-white px-4 sm:px-5 py-3.5 flex flex-wrap items-center gap-x-6 gap-y-3">
        <div className="flex items-center gap-3.5 min-w-0 mr-auto">
          <LiquidToggle on={enabled} onChange={setEnabled} label="Daily automation" />
          <div className="min-w-0">
            <div className="text-[14px] font-bold tracking-[-0.03em] leading-tight">
              Daily automation{' '}
              <span className={enabled ? 'text-[#16733e]' : 'text-black/35'}>{enabled ? 'On' : 'Off'}</span>
            </div>
            <div className="text-[11.5px] text-black/50 leading-tight mt-0.5">
              {enabled ? `Next send ${nextRunDay(now)}, 1–2 PM PH time` : 'Sends every day at 1 PM PH time when on'}
            </div>
          </div>
        </div>

        <dl className="flex items-center gap-5 text-center">
          {(
            [
              ['Queued', counts.queued],
              ['Follow-ups due', counts.followupsDue],
              ['Sent', counts.sent],
              ['Issues', counts.issues],
            ] as const
          ).map(([name, value]) => (
            <div key={name}>
              <dd className={`text-[18px] font-bold leading-none tabular-nums ${name === 'Issues' && value ? 'text-[#c0362c]' : ''}`}>{value}</dd>
              <dt className="mt-1 text-[10px] font-semibold uppercase tracking-[-0.01em] text-black/45 whitespace-nowrap">{name}</dt>
            </div>
          ))}
        </dl>

        <div className="flex items-center gap-2">
          <button type="button" onClick={test} disabled={!!busy} className={btnLight} title="Send the saved email and follow-up to your own inbox">
            <MailCheck className="w-3.5 h-3.5" />
            {busy === 'test' ? 'Sending…' : 'Test'}
          </button>
          <button
            type="button"
            onClick={sendNow}
            disabled={!!busy || (!armed && dueNow === 0)}
            className={armed ? `${btn} bg-[#c0362c] text-white hover:bg-[#a82e25]` : btnDark}
            title={dueNow ? 'Send everything that is due right now' : 'Nothing is due right now'}
          >
            <Send className="w-3.5 h-3.5" />
            {busy === 'run' ? 'Sending…' : armed ? `Send to ${dueNow}?` : 'Send now'}
          </button>
        </div>
      </section>

      {/* Compose + sub-navigation */}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => setCompose('open')}
          className="relative h-12 pl-4 pr-6 rounded-2xl bg-[#c2e7ff] text-[#001d35] text-[14px] font-medium inline-flex items-center gap-3 shadow-[0_1px_2px_rgba(0,0,0,0.12)] hover:shadow-[0_2px_6px_rgba(0,0,0,0.18)] transition-shadow cursor-pointer"
        >
          <Pencil className="w-4.5 h-4.5" />
          Compose
          {dirty && <span className="absolute top-2 right-2 w-2 h-2 rounded-full bg-[#e0a12b]" aria-label="unsaved changes" />}
        </button>
        <div className="min-w-0 flex-1 hidden sm:block">
          <div className="text-[13px] font-semibold truncate">{saved?.subject || 'No email written yet'}</div>
          <div className="text-[11px] text-black/45 truncate">
            {attachment ? `📎 ${attachment.name}` : 'No PDF attached'} ·{' '}
            {saved?.followupBody ? `follow-up after ${saved.followupDays} days` : 'no follow-up'}
            {dirty && saved ? ' · unsaved changes' : ''}
          </div>
        </div>
        <Segmented
          value={view}
          onChange={setView}
          options={[
            {
              id: 'employers',
              label: (
                <>
                  Employers <Count n={list.length} />
                </>
              ),
            },
            { id: 'history', label: 'History' },
          ]}
        />
      </div>

      {loadError && (
        <p role="alert" className="rounded-2xl bg-[#fdecea] text-[#8a2a22] text-[13px] px-4 py-2.5">
          {loadError}
        </p>
      )}

      <div className="lg:flex-1 lg:min-h-0">
        {view === 'employers' && (
          <div className="grid grid-cols-1 lg:grid-cols-[300px_minmax(0,1fr)] gap-3 lg:h-full">
            <section className={`${panel} p-4 lg:min-h-0`}>
              <label htmlFor="o-paste" className={label}>
                Add emails
              </label>
              <textarea
                id="o-paste"
                className={`${textarea} h-40 lg:h-auto lg:flex-1 lg:min-h-0 text-[13px]`}
                value={paste}
                onChange={(e) => setPaste(e.target.value)}
                placeholder={'One per line:\n\nhr@company.com\nhr@company.com, Maria, Acme\nMaria <maria@acme.com>'}
              />
              <button type="button" onClick={add} disabled={!!busy || !paste.trim()} className={`${btnDark} mt-3 w-full`}>
                {busy === 'add' ? 'Adding…' : 'Add to list'}
              </button>
              <p className="mt-2 text-[10.5px] text-black/40 leading-snug">Duplicates and invalid lines are skipped. New emails are ticked and queued.</p>
            </section>

            <section className={`${panel} lg:min-h-0`}>
              <div className="flex flex-wrap items-center gap-2 px-4 pt-3.5 pb-3 border-b border-black/6">
                <label className="flex items-center gap-2 h-8 pl-1 pr-2.5 text-[11.5px] font-semibold uppercase tracking-[-0.01em] cursor-pointer select-none mr-auto">
                  <input
                    ref={selectAllRef}
                    type="checkbox"
                    checked={allTicked}
                    disabled={!visible.length}
                    onChange={toggleAll}
                    className="w-4 h-4 accent-black cursor-pointer"
                  />
                  Select all
                  <span className="font-medium normal-case text-black/40 tracking-normal">
                    {visibleTicked}/{visible.length}
                  </span>
                </label>
                <Segmented
                  size="sm"
                  value={filter}
                  onChange={setFilter}
                  options={[
                    { id: 'all', label: 'All' },
                    { id: 'queued', label: <>Queued <Count n={counts.queued} /></> },
                    { id: 'sent', label: <>Sent <Count n={counts.sent} /></> },
                    { id: 'issues', label: <>Issues <Count n={counts.issues} /></> },
                  ]}
                />
                <div className="relative w-full sm:w-44">
                  <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-black/35" />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search"
                    aria-label="Search employers"
                    className="w-full h-8 rounded-full border border-black/10 bg-white pl-8 pr-3 text-[12px] outline-none focus:border-black"
                  />
                </div>
              </div>

              {visible.length === 0 ? (
                <p className="text-[13px] text-black/45 py-12 text-center">
                  {list.length === 0 ? 'No emails yet. Paste some on the left.' : 'Nothing matches.'}
                </p>
              ) : (
                <ul className="flex-1 min-h-0 max-h-[60vh] lg:max-h-none overflow-y-auto px-2 py-1">
                  {visible.map((r) => {
                    const st = statusOf(r, base, now);
                    const stuck = !!r.sendingAt && now - r.sendingAt > STUCK_AFTER;
                    const canRetry = stuck || (r.status === 'failed' && (r.attempts ?? 0) >= MAX_ATTEMPTS);
                    const canMarkReplied = r.status === 'sent' || r.status === 'followed-up';
                    return (
                      <li key={r.id} className="group flex items-center gap-3 rounded-xl px-2 py-2 hover:bg-black/[0.025]">
                        <input
                          type="checkbox"
                          aria-label={`Send to ${r.email}`}
                          checked={r.selected}
                          onChange={() => updateRecipient(r.id, { selected: !r.selected }).catch(fail)}
                          className="w-4 h-4 shrink-0 accent-black cursor-pointer"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="text-[13px] font-semibold truncate">{r.email}</div>
                          {(r.name || r.company) && <div className="text-[11px] text-black/45 truncate">{[r.name, r.company].filter(Boolean).join(' · ')}</div>}
                        </div>
                        <Chip tone={st.tone} title={st.title}>
                          {st.text}
                        </Chip>
                        <div className="flex items-center gap-0.5 shrink-0 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100 transition-opacity">
                          {canMarkReplied && (
                            <button
                              type="button"
                              title="Use this when the employer answered you. Their follow-up will not be sent."
                              onClick={() => updateRecipient(r.id, { status: 'replied' }).catch(fail)}
                              className="h-7 px-2.5 rounded-full text-[10px] font-semibold uppercase text-black/55 hover:text-black hover:bg-black/5 cursor-pointer"
                            >
                              Mark replied
                            </button>
                          )}
                          {r.status === 'replied' && (
                            <button
                              type="button"
                              title="Undo: send their follow-up as planned"
                              onClick={() => updateRecipient(r.id, { status: r.followupAt ? 'followed-up' : r.sentAt ? 'sent' : 'pending' }).catch(fail)}
                              className="h-7 px-2.5 rounded-full text-[10px] font-semibold uppercase text-black/55 hover:text-black hover:bg-black/5 cursor-pointer"
                            >
                              Undo
                            </button>
                          )}
                          {canRetry && (
                            <button
                              type="button"
                              title={stuck ? 'Retry (only if it is not in your Sent folder)' : 'Retry'}
                              aria-label={`Retry ${r.email}`}
                              onClick={() =>
                                updateRecipient(r.id, stuck ? { sendingAt: null } : { attempts: 0, status: 'pending', lastError: null }).catch(fail)
                              }
                              className={`${iconBtn} text-black/45 hover:text-black hover:bg-black/5`}
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {stuck && (
                            <button
                              type="button"
                              title="Mark sent (it is in your Sent folder)"
                              aria-label={`Mark ${r.email} as sent`}
                              onClick={() =>
                                updateRecipient(
                                  r.id,
                                  r.sentAt
                                    ? { status: 'followed-up', followupAt: r.sendingAt!, sendingAt: null }
                                    : { status: 'sent', sentAt: r.sendingAt!, sendingAt: null },
                                ).catch(fail)
                              }
                              className={`${iconBtn} text-black/45 hover:text-black hover:bg-black/5`}
                            >
                              <Check className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            title="Remove"
                            aria-label={`Remove ${r.email}`}
                            onClick={() => updateMany([r.id], 'delete').catch(fail)}
                            className={`${iconBtn} text-black/35 hover:text-[#c0362c] hover:bg-[#fdecea]`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
        )}

        {view === 'history' && (
          <section className={`${panel} lg:h-full`}>
            {runs.length === 0 ? (
              <p className="text-[13px] text-black/45 py-12 text-center">Nothing sent yet.</p>
            ) : (
              <ul className="flex-1 min-h-0 max-h-[70vh] lg:max-h-none overflow-y-auto divide-y divide-black/6 px-4 sm:px-5">
                {runs.map((r) => (
                  <li key={r.id} className="py-3">
                    <details className="group">
                      <summary className="flex flex-wrap items-center gap-x-3 gap-y-1 cursor-pointer list-none">
                        <span className="text-[13px] font-bold tabular-nums w-36">{when(r.at)}</span>
                        <Chip tone={r.trigger === 'cron' ? 'neutral' : 'blue'}>{r.trigger === 'cron' ? 'Daily 1 PM' : 'Manual'}</Chip>
                        <span className="text-[12px] text-black/60">
                          {r.status === 'running'
                            ? 'Running…'
                            : r.note ??
                              `${r.sent} new · ${plural(r.followups, 'follow-up')}${r.failed ? ` · ${r.failed} failed` : ''}${
                                r.left ? ` · ${r.left} left over` : ''
                              }`}
                        </span>
                        {r.details?.length > 0 && (
                          <span className="ml-auto text-[10.5px] font-semibold uppercase text-black/35 group-open:hidden">Details</span>
                        )}
                      </summary>
                      {r.details?.length > 0 && (
                        <ul className="mt-2 flex flex-col gap-1 pl-1">
                          {r.details.map((d, i) => (
                            <li key={i} className="text-[12px] flex items-center gap-2 min-w-0">
                              <span className={d.ok ? 'text-[#16733e]' : 'text-[#c0362c]'}>{d.ok ? '✓' : '✕'}</span>
                              <span className="truncate">{d.email}</span>
                              <span className="text-black/40 shrink-0">{d.kind === 'first' ? 'email' : 'follow-up'}</span>
                              {d.error && <span className="text-[#8a2a22] truncate">{d.error}</span>}
                            </li>
                          ))}
                        </ul>
                      )}
                    </details>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>

      <ComposeWindow
        mode={compose}
        setMode={setCompose}
        draft={draft}
        setDraft={setDraft}
        dirty={dirty}
        busy={busy}
        attachment={attachment}
        ticked={counts.ticked}
        onSave={save}
        onTest={test}
        onPickPdf={pickPdf}
        onDiscard={() => setDraft(base)}
      />

      {toast && (
        <div
          key={toast.id}
          role={toast.tone === 'err' ? 'alert' : 'status'}
          className={`admin-toast fixed left-1/2 bottom-5 z-50 -translate-x-1/2 flex items-center gap-3 max-w-[calc(100vw-2rem)] rounded-full pl-4 pr-1.5 py-1.5 text-[13px] font-medium shadow-[0_10px_30px_rgba(0,0,0,0.18)] ${
            toast.tone === 'ok' ? 'bg-black text-white' : 'bg-[#c0362c] text-white'
          }`}
        >
          <span className="min-w-0">{toast.text}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setToast(null)} className={`${iconBtn} w-7 h-7 hover:bg-white/15`}>
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
};
