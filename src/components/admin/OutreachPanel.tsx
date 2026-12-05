import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Paperclip, Send, Trash2, RotateCcw, Check } from 'lucide-react';
import { Card } from './Card';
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

const DAY = 86_400_000;
const STUCK_AFTER = 10 * 60_000;

const input =
  'w-full h-11 rounded-xl border border-black/12 bg-white px-3.5 text-[14px] outline-none transition focus:border-black placeholder:text-black/30';
const textarea =
  'w-full rounded-xl border border-black/12 bg-white px-3.5 py-3 text-[14px] leading-relaxed outline-none transition focus:border-black placeholder:text-black/30 resize-y';
const label = 'block text-[11px] font-semibold uppercase tracking-[-0.01em] text-black/50 mb-1.5';
const btn =
  'h-9 px-4 rounded-full text-[12px] font-semibold uppercase tracking-[-0.02em] transition cursor-pointer disabled:opacity-40 disabled:cursor-default inline-flex items-center gap-1.5';
const btnDark = `${btn} bg-black text-white hover:bg-black/85`;
const btnLight = `${btn} border border-black/10 bg-white hover:border-black/30`;

const kb = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`);
const when = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

const Toggle: React.FC<{ on: boolean; disabled?: boolean; onChange: (on: boolean) => void; label: string }> = ({ on, disabled, onChange, label: text }) => (
  <button
    type="button"
    role="switch"
    aria-checked={on}
    aria-label={text}
    disabled={disabled}
    onClick={() => onChange(!on)}
    className={`relative w-12 h-7 shrink-0 rounded-full transition cursor-pointer disabled:opacity-40 disabled:cursor-default ${on ? 'bg-[#1f9d55]' : 'bg-black/15'}`}
  >
    <span className={`absolute top-1 left-1 w-5 h-5 rounded-full bg-white shadow transition-transform ${on ? 'translate-x-5' : ''}`} />
  </button>
);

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

const statusOf = (r: Recipient, settings: OutreachSettings, now: number): { tone: Tone; text: string; title?: string } => {
  if (r.sendingAt && now - r.sendingAt > STUCK_AFTER)
    return { tone: 'amber', text: 'Interrupted', title: 'A run stopped while sending. Check your Gmail Sent folder, then Retry or Mark sent.' };
  if (r.sendingAt) return { tone: 'amber', text: 'Sending…' };
  switch (r.status) {
    case 'pending':
      return r.selected ? { tone: 'neutral', text: 'Queued' } : { tone: 'neutral', text: 'Not ticked' };
    case 'failed':
      return { tone: 'red', text: (r.attempts ?? 0) >= 3 ? 'Failed · gave up' : 'Failed · will retry', title: r.lastError ?? undefined };
    case 'sent': {
      const due = r.sentAt ? r.sentAt + settings.followupDays * DAY : 0;
      const noFollowup = !settings.followupBody.trim() || settings.followupDays <= 0;
      return {
        tone: 'green',
        text: noFollowup ? `Sent ${day(r.sentAt!)}` : `Sent ${day(r.sentAt!)} · follow-up ${due <= now ? 'due' : day(due)}`,
        title: r.lastError ? `Follow-up error: ${r.lastError}` : undefined,
      };
    }
    case 'followed-up':
      return { tone: 'blue', text: `Followed up ${day(r.followupAt!)}` };
    case 'replied':
      return { tone: 'blue', text: 'Replied · stopped' };
    case 'opted-out':
      return { tone: 'neutral', text: 'Opted out' };
  }
};

/* ------------------------------------------------------------------------------------------- */

export const OutreachPanel: React.FC = () => {
  const [saved, setSaved] = useState<OutreachSettings | null | undefined>(undefined);
  const [draft, setDraft] = useState<OutreachSettings>(DEFAULT_SETTINGS);
  const [recipients, setRecipients] = useState<Recipient[] | null>(null);
  const [runs, setRuns] = useState<OutreachRun[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState<null | 'save' | 'upload' | 'add' | 'test' | 'run' | 'toggle'>(null);
  const [paste, setPaste] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const fileInput = useRef<HTMLInputElement>(null);
  const loadedOnce = useRef(false);

  useEffect(() => {
    const offs = [
      subscribeSettings((s) => {
        setSaved(s);
        // Fill the form from the database once; after that, keep the admin's unsaved edits.
        if (!loadedOnce.current) {
          loadedOnce.current = true;
          if (s) setDraft(s);
        }
      }, setError),
      subscribeRecipients(setRecipients, setError),
      subscribeRuns(setRuns, setError),
    ];
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      offs.forEach((off) => off());
      clearInterval(id);
    };
  }, []);

  const base = saved ?? DEFAULT_SETTINGS;
  const dirty =
    saved === null ||
    (['fromName', 'subject', 'body', 'followupBody', 'followupDays'] as const).some((k) => draft[k] !== base[k]);
  const attachment = saved?.attachment ?? null;
  const list = useMemo(() => recipients ?? [], [recipients]);

  const counts = useMemo(() => {
    const c = { selected: 0, queued: 0, sent: 0, followups: 0, failed: 0 };
    for (const r of list) {
      if (r.selected) c.selected += 1;
      if (r.selected && (r.status === 'pending' || (r.status === 'failed' && (r.attempts ?? 0) < 3))) c.queued += 1;
      if (r.status === 'sent' || r.status === 'followed-up') c.sent += 1;
      if (r.status === 'followed-up') c.followups += 1;
      if (r.status === 'failed') c.failed += 1;
    }
    return c;
  }, [list]);

  const allTicked = list.length > 0 && counts.selected === list.length;
  const someTicked = counts.selected > 0 && !allTicked;
  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someTicked;
  }, [someTicked]);

  const flash = (tone: 'ok' | 'err', text: string) => setNotice({ tone, text });

  const run = async <T,>(kind: NonNullable<typeof busy>, fn: () => Promise<T>) => {
    setBusy(kind);
    setNotice(null);
    try {
      return await fn();
    } catch (e) {
      flash('err', (e as Error).message || 'Something went wrong.');
      return undefined;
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
        followupDays: Math.max(0, Math.min(60, Math.round(Number(draft.followupDays) || 0))),
        ...(saved ? {} : { enabled: false, attachment: null }),
      });
      flash('ok', 'Saved. The next send uses this version.');
    });

  const pickPdf = (file: File | undefined) => {
    if (!file) return;
    if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) return flash('err', 'Choose a PDF file.');
    if (file.size > MAX_PDF_BYTES) return flash('err', `PDF is ${kb(file.size)}. Keep it under ${kb(MAX_PDF_BYTES)}.`);
    run('upload', async () => {
      await uploadPdf(file, attachment);
      flash('ok', `${file.name} attached.`);
    });
  };

  const setEnabled = (on: boolean) =>
    run('toggle', async () => {
      if (on && (!saved || !saved.subject || !saved.body)) return flash('err', 'Save your email first.');
      if (on && !attachment) return flash('err', 'Attach your PDF first.');
      await saveSettings({ enabled: on });
      flash('ok', on ? 'Automation on. It sends daily at 1 PM Philippine time.' : 'Automation off. Nothing will be sent.');
    });

  const add = () =>
    run('add', async () => {
      const { entries, invalid } = parseRecipients(paste, new Set(list.map((r) => r.email)));
      if (!entries.length) return flash('err', invalid ? `No valid new emails (${invalid} invalid).` : 'Those emails are already on the list.');
      await addRecipients(entries);
      setPaste('');
      flash('ok', `Added ${entries.length} email${entries.length === 1 ? '' : 's'}${invalid ? ` · ${invalid} invalid line${invalid === 1 ? '' : 's'} skipped` : ''}.`);
    });

  const test = () =>
    run('test', async () => {
      if (dirty) return flash('err', 'Save your changes first. The test sends the saved version.');
      const res = await callOutreach('test');
      if (res.ok) flash('ok', `Test sent to ${res.to}. Check that inbox, and its spam folder.`);
      else flash('err', res.error || 'Test failed.');
    });

  const sendNow = () =>
    run('run', async () => {
      if (dirty) return flash('err', 'Save your changes first.');
      const res = await callOutreach('run');
      if (!res.ok) return flash('err', res.error || 'Send failed.');
      if (res.note) return flash('ok', res.note);
      flash(
        res.failed ? 'err' : 'ok',
        `Sent ${res.sent ?? 0} new · ${res.followups ?? 0} follow-ups${res.failed ? ` · ${res.failed} failed` : ''}${res.left ? ` · ${res.left} left for the next run` : ''}.`,
      );
    });

  const toggleAll = () => updateMany(list.map((r) => r.id), { selected: !allTicked }).catch((e) => flash('err', e.message));

  if (saved === undefined || recipients === null) {
    return error ? (
      <p role="alert" className="mt-8 rounded-2xl bg-[#fdecea] text-[#8a2a22] text-[13px] px-4 py-3">
        Couldn't load outreach: {error}
      </p>
    ) : (
      <p className="py-24 text-center text-[13px] text-black/45">Loading…</p>
    );
  }

  return (
    <div className="flex flex-col gap-4 sm:gap-5 pt-6 sm:pt-8">
      {error && (
        <p role="alert" className="rounded-2xl bg-[#fdecea] text-[#8a2a22] text-[13px] px-4 py-3">
          {error}
        </p>
      )}

      {/* Automation */}
      <section className="rounded-2xl border border-black/7 bg-white p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center gap-4 lg:gap-6">
        <div className="flex items-center gap-4 min-w-0 flex-1">
          <Toggle on={!!saved?.enabled} disabled={busy === 'toggle'} onChange={setEnabled} label="Daily automation" />
          <div className="min-w-0">
            <div className="text-[15px] font-bold tracking-[-0.03em]">
              Daily automation {saved?.enabled ? <span className="text-[#16733e]">on</span> : <span className="text-black/40">off</span>}
            </div>
            <div className="text-[12px] text-black/50">
              Every day, 1:00–2:00 PM Philippine time. Each employer gets your email once, then one follow-up.
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={test} disabled={!!busy} className={btnLight}>
            {busy === 'test' ? 'Sending…' : 'Send test to me'}
          </button>
          <button type="button" onClick={sendNow} disabled={!!busy} className={btnDark}>
            <Send className="w-3.5 h-3.5" />
            {busy === 'run' ? 'Sending…' : 'Send now'}
          </button>
        </div>
      </section>

      {notice && (
        <p
          role="status"
          className={`rounded-2xl text-[13px] px-4 py-3 ${notice.tone === 'ok' ? 'bg-[#e7f6ec] text-[#16733e]' : 'bg-[#fdecea] text-[#8a2a22]'}`}
        >
          {notice.text}
        </p>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        {[
          ['Emails', list.length, `${counts.selected} ticked`],
          ['Queued', counts.queued, 'get your email next run'],
          ['Sent', counts.sent, `${counts.followups} followed up`],
          ['Failed', counts.failed, 'hover a row for the reason'],
        ].map(([title, value, sub]) => (
          <div key={title} className="rounded-2xl border border-black/7 bg-white p-4 sm:p-5">
            <div className="text-[11px] font-semibold uppercase tracking-[-0.01em] text-black/50">{title}</div>
            <div className="mt-2 text-[32px] font-bold leading-none tracking-tighter tabular-nums">{value}</div>
            <div className="mt-1.5 text-[11px] text-black/45">{sub}</div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,6fr)_minmax(0,6fr)] gap-4 sm:gap-5 items-start">
        {/* Compose */}
        <Card
          title="Email"
          aside={
            dirty ? (
              <Chip tone="amber">Unsaved</Chip>
            ) : (
              <span className="text-[11px] font-medium text-black/45">Saved {saved?.updatedAt ? when(saved.updatedAt) : ''}</span>
            )
          }
        >
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-3">
              <div>
                <label htmlFor="o-from" className={label}>
                  From name
                </label>
                <input id="o-from" className={input} value={draft.fromName} onChange={(e) => setDraft({ ...draft, fromName: e.target.value })} />
              </div>
              <div>
                <label htmlFor="o-subject" className={label}>
                  Subject
                </label>
                <input
                  id="o-subject"
                  className={input}
                  maxLength={200}
                  value={draft.subject}
                  onChange={(e) => setDraft({ ...draft, subject: e.target.value })}
                />
              </div>
            </div>

            <div>
              <label htmlFor="o-body" className={label}>
                Message
              </label>
              <textarea id="o-body" rows={12} className={textarea} value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
              <p className="mt-1.5 text-[11px] text-black/45">
                <code className="font-semibold">{'{name}'}</code> becomes the person's name (or "there"),{' '}
                <code className="font-semibold">{'{company}'}</code> their company (or "your team").
              </p>
            </div>

            <div>
              <span className={label}>Attachment</span>
              <div className="flex items-center gap-3 rounded-xl border border-black/12 px-3.5 py-3">
                <span className="w-9 h-9 shrink-0 rounded-full bg-black/5 grid place-items-center">
                  {attachment ? <FileText className="w-4 h-4" /> : <Paperclip className="w-4 h-4 text-black/40" />}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-semibold truncate">{attachment ? attachment.name : 'No PDF attached'}</div>
                  <div className="text-[11px] text-black/45">{attachment ? kb(attachment.size) : `PDF, up to ${kb(MAX_PDF_BYTES)}`}</div>
                </div>
                <input
                  ref={fileInput}
                  type="file"
                  accept="application/pdf,.pdf"
                  className="hidden"
                  onChange={(e) => {
                    pickPdf(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
                <button type="button" onClick={() => fileInput.current?.click()} disabled={!!busy} className={btnLight}>
                  {busy === 'upload' ? 'Uploading…' : attachment ? 'Replace' : 'Attach PDF'}
                </button>
              </div>
            </div>

            <div className="border-t border-black/6 pt-4">
              <div className="flex items-end justify-between gap-3 mb-1.5">
                <label htmlFor="o-followup" className={`${label} mb-0`}>
                  Follow-up (same thread, no attachment)
                </label>
                <label className="flex items-center gap-1.5 text-[11px] text-black/50">
                  after
                  <input
                    type="number"
                    min={1}
                    max={60}
                    value={draft.followupDays}
                    onChange={(e) => setDraft({ ...draft, followupDays: Number(e.target.value) })}
                    className="w-14 h-8 rounded-lg border border-black/12 px-2 text-[13px] text-black outline-none focus:border-black"
                  />
                  days
                </label>
              </div>
              <textarea
                id="o-followup"
                rows={6}
                className={textarea}
                value={draft.followupBody}
                onChange={(e) => setDraft({ ...draft, followupBody: e.target.value })}
                placeholder="Leave empty to send no follow-up."
              />
            </div>

            <div className="flex justify-end">
              <button type="button" onClick={save} disabled={!!busy || !dirty} className={btnDark}>
                {busy === 'save' ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        </Card>

        {/* Recipients */}
        <Card title="Employers" aside={<span className="text-[11px] font-medium text-black/45">{list.length} emails</span>}>
          <label htmlFor="o-paste" className={label}>
            Add emails
          </label>
          <textarea
            id="o-paste"
            rows={4}
            className={textarea}
            value={paste}
            onChange={(e) => setPaste(e.target.value)}
            placeholder={'One per line:\nhr@company.com\nhr@company.com, Maria, Acme Inc.\nMaria Santos <maria@acme.com>'}
          />
          <div className="mt-2 flex justify-end">
            <button type="button" onClick={add} disabled={!!busy || !paste.trim()} className={btnDark}>
              {busy === 'add' ? 'Adding…' : 'Add'}
            </button>
          </div>

          <div className="mt-4 flex items-center justify-between gap-3 border-b border-black/6 pb-2.5">
            <label className="flex items-center gap-2.5 text-[12px] font-semibold uppercase tracking-[-0.01em] cursor-pointer select-none">
              <input
                ref={selectAllRef}
                type="checkbox"
                checked={allTicked}
                disabled={!list.length}
                onChange={toggleAll}
                className="w-4 h-4 accent-black cursor-pointer"
              />
              Select all
            </label>
            <span className="text-[11px] text-black/45">Ticked emails are sent to. Untick to pause.</span>
          </div>

          {list.length === 0 ? (
            <p className="text-[13px] text-black/45 py-8 text-center">No emails yet. Paste some above.</p>
          ) : (
            <ul className="flex flex-col divide-y divide-black/6 max-h-150 overflow-y-auto -mr-2 pr-2">
              {list.map((r) => {
                const st = statusOf(r, base, now);
                const stuck = !!r.sendingAt && now - r.sendingAt > STUCK_AFTER;
                const canRetry = stuck || (r.status === 'failed' && (r.attempts ?? 0) >= 3);
                const canMarkReplied = r.status === 'sent' || r.status === 'followed-up';
                return (
                  <li key={r.id} className="py-2.5 flex items-center gap-3">
                    <input
                      type="checkbox"
                      aria-label={`Send to ${r.email}`}
                      checked={r.selected}
                      onChange={() => updateRecipient(r.id, { selected: !r.selected }).catch((e) => flash('err', e.message))}
                      className="w-4 h-4 shrink-0 accent-black cursor-pointer"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-semibold truncate">{r.email}</div>
                      {(r.name || r.company) && (
                        <div className="text-[11px] text-black/45 truncate">{[r.name, r.company].filter(Boolean).join(' · ')}</div>
                      )}
                    </div>
                    <Chip tone={st.tone} title={st.title}>
                      {st.text}
                    </Chip>
                    <div className="flex items-center shrink-0">
                      {canRetry && (
                        <button
                          type="button"
                          title={stuck ? 'Retry (only if it is not in your Sent folder)' : 'Retry'}
                          aria-label={`Retry ${r.email}`}
                          onClick={() =>
                            updateRecipient(r.id, stuck ? { sendingAt: null } : { attempts: 0, status: 'pending', lastError: null }).catch((e) =>
                              flash('err', e.message),
                            )
                          }
                          className="w-8 h-8 rounded-full grid place-items-center text-black/45 hover:text-black hover:bg-black/5 cursor-pointer"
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
                              r.sentAt ? { status: 'followed-up', followupAt: r.sendingAt!, sendingAt: null } : { status: 'sent', sentAt: r.sendingAt!, sendingAt: null },
                            ).catch((e) => flash('err', e.message))
                          }
                          className="w-8 h-8 rounded-full grid place-items-center text-black/45 hover:text-black hover:bg-black/5 cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" />
                        </button>
                      )}
                      {canMarkReplied && (
                        <button
                          type="button"
                          title="They replied: stop the follow-up"
                          aria-label={`Mark ${r.email} as replied`}
                          onClick={() => updateRecipient(r.id, { status: 'replied' }).catch((e) => flash('err', e.message))}
                          className="h-7 px-2 rounded-full text-[10px] font-semibold uppercase text-black/45 hover:text-black hover:bg-black/5 cursor-pointer"
                        >
                          Replied
                        </button>
                      )}
                      <button
                        type="button"
                        title="Remove"
                        aria-label={`Remove ${r.email}`}
                        onClick={() => updateMany([r.id], 'delete').catch((e) => flash('err', e.message))}
                        className="w-8 h-8 rounded-full grid place-items-center text-black/35 hover:text-[#c0362c] hover:bg-[#fdecea] cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>

      {/* History */}
      <Card title="Send history" aside={<span className="text-[11px] font-medium text-black/45">Last {runs.length} runs</span>}>
        {runs.length === 0 ? (
          <p className="text-[13px] text-black/45 py-6 text-center">Nothing sent yet.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-black/6">
            {runs.map((r) => (
              <li key={r.id} className="py-2.5">
                <details className="group">
                  <summary className="flex flex-wrap items-center gap-x-3 gap-y-1 cursor-pointer list-none">
                    <span className="text-[13px] font-bold tabular-nums w-36">{when(r.at)}</span>
                    <Chip tone={r.trigger === 'cron' ? 'neutral' : 'blue'}>{r.trigger === 'cron' ? 'Daily 1 PM' : 'Manual'}</Chip>
                    <span className="text-[12px] text-black/60">
                      {r.status === 'running'
                        ? 'Running…'
                        : r.note ??
                          `${r.sent} new · ${r.followups} follow-ups${r.failed ? ` · ${r.failed} failed` : ''}${r.left ? ` · ${r.left} left over` : ''}`}
                    </span>
                  </summary>
                  {r.details?.length > 0 && (
                    <ul className="mt-2 ml-1 flex flex-col gap-1">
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
      </Card>
    </div>
  );
};
