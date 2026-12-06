// GW Auto-apply: the browser half of the admin's auto-apply robot.
//
// The Jobs tab (open in this same browser, signed in as admin) sends one job at a time. This opens it in ONE
// reusable background tab (in an "Auto-apply" tab group), follows the link to the application form,
// fills it only with facts from the CV (applicant.js), attaches the CV and checks every value. It presses Submit
// only when nothing is unanswered, the form names the job, and there is no CAPTCHA or sign-in. When a job board
// wants an account it brings that tab forward and waits for Gene to sign in (e.g. "Continue with Google"), then
// goes on with the same job; it never types a password or creates an account itself.
// It never answers a "verify you are human" check: it brings that tab forward and waits for Gene.
//
// Indeed PH and JobStreet PH have no public feed: on request it reads their search pages here, in Gene's signed-in
// browser, at a person's pace (harvest), and applies through their own multi-step forms, which use the CV already
// on his profile there (wizard). Results go back to the Jobs tab, which records them in Firestore.
import { APPLICANT } from './applicant.js';
import { readCards, readDetail } from './boards.js';
import {
  attachFile,
  buttonLabels,
  checkForm,
  clickApply,
  clickMarked,
  fieldErrors,
  fillFields,
  findNext,
  isChallenged,
  pageInfo,
  planForm,
  stepSignature,
  submitOutcome,
} from './form-page.js';

const ALLOWED_ORIGINS = ['https://www.genemat.site', 'https://genemat.site', 'http://localhost:5173'];
// Need a sign-in or forbid bots: left for Gene.
const BLOCKED_HOSTS = /(^|\.)(linkedin\.com|glassdoor\.[a-z.]+|myworkdayjobs\.com|workday\.com|facebook\.com)$/i;
// Sign-in pages that live on another domain than the board itself.
const AUTH_HOSTS = /(^|\.)(login\.seek\.com|secure\.indeed\.com)$/i;
const BOARD_HOSTS = { Indeed: /^ph\.indeed\.com$/i, JobStreet: /^ph\.jobstreet\.com$/i };
const DEV_TITLE = /develop|engineer|programmer|front[\s-]?end|back[\s-]?end|full[\s-]?stack|fullstack|\bweb\b|react|next\.?js|node|typescript|javascript|php|wordpress|shopify|software/i;
const MAX_DETAILS = 25;
const MAX_STEPS = 12;
const STEP_WAIT_MS = 15_000;
const VERIFY_WAIT_MS = 3 * 60_000;
// A job board's own sign-up / sign-in wall (e.g. We Work Remotely, Himalayas). Gene signs in once in Brave;
// the robot never types a password or creates an account.
const SIGNIN_WAIT_MS = 5 * 60_000;
const GOOGLE_SIGNIN = /(^|\.)accounts\.google\.com$/i;
const SIGNIN_PATH = /sign[-_]?(up|in)|log[-_]?in|register|onboarding|create[-_]?account|\/auth(\/|$)/i;
const STOP = new Set(['remote', 'senior', 'junior', 'full', 'time', 'with', 'and', 'the', 'for', 'level', 'contract', 'mid']);

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const words = (s) => norm(s).split(' ').filter((w) => w.length >= 3 && !STOP.has(w));
const siteOf = (host) => host.split('.').slice(-2).join('.');
const hostOf = (url) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};

/* ------------------------------------------------------------------------------------------- */
/* The one work tab                                                                              */

let workTabId = null;

async function workTab() {
  if (workTabId != null) {
    try {
      const tab = await chrome.tabs.get(workTabId);
      if (tab.groupId >= 0) await chrome.tabGroups.update(tab.groupId, { collapsed: false }).catch(() => {});
      return workTabId;
    } catch {
      workTabId = null;
    }
  }
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
  workTabId = tab.id;
  await groupTab(tab.id);
  return tab.id;
}

async function groupTab(tabId) {
  try {
    const groupId = await chrome.tabs.group({ tabIds: tabId });
    // Brave freezes collapsed groups, so the application page cannot render or run injected scripts there.
    await chrome.tabGroups.update(groupId, { title: 'Auto-apply', color: 'blue', collapsed: false });
  } catch {
    // Tab groups are optional; the tab still works without one.
  }
}

async function poll(read, timeout = STEP_WAIT_MS) {
  const until = Date.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await sleep(500);
  } while (Date.now() < until);
  return null;
}

async function go(tabId, url) {
  await chrome.tabs.update(tabId, { url });
  await poll(async () => {
    const tab = await chrome.tabs.get(tabId);
    return tab.status === 'complete' && !tab.pendingUrl && /^https?:/.test(tab.url || '');
  }, 30_000);
}

/** Runs one of the form-page.js functions in a frame of the tab (the top frame by default). */
async function run(tabId, func, args = [], frameId = 0, world = 'ISOLATED') {
  const tab = await chrome.tabs.get(tabId);
  if (tab.frozen && tab.groupId >= 0) await chrome.tabGroups.update(tab.groupId, { collapsed: false }).catch(() => {});
  let timer;
  try {
    const script = chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func, args, world });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Brave did not respond while running a script in the work tab')), 15_000);
    });
    const [response] = await Promise.race([script, timeout]);
    return response?.result;
  } finally {
    clearTimeout(timer);
  }
}

/** Runs it in every frame that allows it; frames that can't be scripted are skipped. */
async function runAll(tabId, func, args = []) {
  const frames = (await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)) ?? [{ frameId: 0 }];
  const out = [];
  for (const f of frames) {
    try {
      out.push({ frameId: f.frameId, result: await run(tabId, func, args, f.frameId) });
    } catch {
      // about:blank, chrome://, sandboxed or still-loading frames
    }
  }
  return out;
}

const challenged = (tabId) => run(tabId, isChallenged).catch(() => false);

/** Brings a "verify you are human" page forward and waits for Gene to answer it. Never answers it itself. */
async function waitForHuman(tabId, report) {
  const tab = await chrome.tabs.get(tabId);
  await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  report({ waiting: hostOf(tab.url), reason: 'verify' });
  const until = Date.now() + VERIFY_WAIT_MS;
  while (Date.now() < until && (await challenged(tabId))) await sleep(2_000);
  report({ waiting: null });
  return !(await challenged(tabId));
}

// A site whose sign-in Gene was asked for in the last hour is not asked again (no tab grabbing while he's away).
const signinAsked = new Map();

/** On the job board's own sign-up / sign-in page (or Google's sign-in while he uses "Continue with Google")? */
async function onSigninWall(tabId, jobUrl) {
  const url = new URL((await chrome.tabs.get(tabId)).url);
  if (GOOGLE_SIGNIN.test(url.hostname) || AUTH_HOSTS.test(url.hostname)) return true;
  if (siteOf(url.hostname) !== siteOf(hostOf(jobUrl))) return false;
  if (SIGNIN_PATH.test(url.pathname)) return true;
  return !!(await run(tabId, pageInfo).catch(() => null))?.password;
}

/** Brings the sign-in page forward and waits for Gene to sign in himself. True once he has. */
async function waitForSignin(tabId, jobUrl, report) {
  const tab = await chrome.tabs.get(tabId);
  const site = hostOf(tab.url);
  if (Date.now() - (signinAsked.get(site) ?? 0) < 60 * 60_000) return false;
  signinAsked.set(site, Date.now());
  await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  report({ waiting: site, reason: 'signin' });
  const until = Date.now() + SIGNIN_WAIT_MS;
  let walled = true;
  while (Date.now() < until && (walled = await onSigninWall(tabId, jobUrl).catch(() => true))) await sleep(2_000);
  report({ waiting: null });
  if (!walled) signinAsked.delete(site);
  return !walled;
}

/* ------------------------------------------------------------------------------------------- */
/* One application                                                                               */

let cvCache = null;
async function loadCv(url) {
  if (cvCache?.url === url) return cvCache;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Couldn't download the CV (${res.status})`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  cvCache = { url, base64: btoa(binary), name: decodeURIComponent(url.split('/').pop() || 'CV.pdf') };
  return cvCache;
}

// Watch before clicking, including target=_blank links opened without a tab opener.
async function followButton(tabId, selector, opensApplication = false) {
  const before = await run(tabId, stepSignature);
  let popup = null;
  const onTarget = (event) => {
    if (event.sourceTabId === tabId) popup = event.tabId;
  };
  const onTab = (tab) => {
    if (tab.openerTabId === tabId) popup = tab.id;
  };
  chrome.webNavigation.onCreatedNavigationTarget.addListener(onTarget);
  chrome.tabs.onCreated.addListener(onTab);
  try {
    if (opensApplication) {
      const clicked = await run(tabId, clickApply, [selector], 0, 'MAIN').catch(() => null);
      if (clicked?.clicked === false) return null;
      if (/^https?:\/\//.test(clicked?.target || '')) {
        await go(tabId, clicked.target);
        return tabId;
      }
    } else if ((await run(tabId, clickMarked, [selector]).catch(() => null)) === false) {
      return null;
    }
    const destination = await poll(async () => {
      const tab = await chrome.tabs.get(popup ?? tabId).catch(() => null);
      if (!tab || tab.pendingUrl || !/^https?:/.test(tab.url || '')) return null;
      const signature = await run(tab.id, stepSignature).catch(() => null);
      return signature && (tab.id !== tabId || signature !== before) ? tab.id : null;
    });
    if (destination != null && destination !== tabId) {
      workTabId = destination;
      await chrome.tabs.remove(tabId).catch(() => {});
      await groupTab(destination);
    }
    return destination;
  } finally {
    chrome.webNavigation.onCreatedNavigationTarget.removeListener(onTarget);
    chrome.tabs.onCreated.removeListener(onTab);
  }
}

function jobNamed(text, title) {
  const normalized = ` ${norm(text)} `;
  const full = norm(title);
  const parts = words(title);
  return !!full && (normalized.includes(` ${full} `) || (parts.length > 0 && parts.every((part) => normalized.includes(` ${part} `))));
}

async function pageProblem(tabId, message) {
  const [tab, labels] = await Promise.all([chrome.tabs.get(tabId), run(tabId, buttonLabels).catch(() => [])]);
  return `${message} on ${hostOf(tab.url) || 'the application page'} (${String(tab.title || 'untitled').slice(0, 65)}). Buttons seen: ${labels?.slice(0, 10).join(' / ') || 'none'}`;
}

/** Follows the advertised application action through board and employer pages. */
async function findForm(tabId, job, cover, report, startUrl = job.url) {
  if (startUrl) await go(tabId, startUrl);
  const requested = new URL(job.url);
  const indeedKey = /(^|\.)indeed\.com$/i.test(requested.hostname) ? requested.searchParams.get('jk') : null;
  let indeedListing = false;
  let askedSignin = false;
  const visited = new Set();
  for (let hop = 0; hop < 8; hop++) {
    const screen = await poll(async () => {
      const tab = await chrome.tabs.get(tabId);
      if (tab.pendingUrl || !/^https?:/.test(tab.url || '')) return null;
      const page = new URL(tab.url);
      if (indeedKey && page.hostname === requested.hostname && page.pathname === '/viewjob' && page.searchParams.get('jk') === indeedKey) indeedListing = true;
      if (await challenged(tabId)) return { verify: true };
      if (BLOCKED_HOSTS.test(page.hostname)) return { problem: `${page.hostname} requires manual application` };
      if (AUTH_HOSTS.test(page.hostname) || GOOGLE_SIGNIN.test(page.hostname) || SIGNIN_PATH.test(page.pathname)) return { signin: page };
      const wizard = isWizard(page);
      if (wizard) {
        const plan = await run(tabId, planForm, [{ facts: APPLICANT, cover, wizard }]).catch(() => null);
        if (plan?.login) return { signin: page };
        if (plan?.hasStep || plan?.captcha) return { wizard };
      } else {
        const plans = await runAll(tabId, planForm, [{ facts: APPLICANT, cover }]);
        const found = plans.find((p) => p.result?.found && !p.result.login);
        if (found) return { frameId: found.frameId, plan: found.result };
        if (plans.find((p) => p.frameId === 0)?.result?.login) return { signin: page };
      }
      const next = await run(tabId, findNext).catch(() => null);
      if (next) return { next, page };
      return null;
    });
    if (!screen) return { tabId, problem: await pageProblem(tabId, "Couldn't find Apply, Continue or Submit") };
    if (screen.verify) {
      if (await waitForHuman(tabId, report)) continue;
      const site = hostOf((await chrome.tabs.get(tabId)).url);
      return { tabId, verify: site, problem: `${site} asked to verify you're human: click "Verify" in the Auto-apply tab, then press Try again` };
    }
    if (screen.signin) {
      const page = screen.signin;
      const signInUrl = AUTH_HOSTS.test(page.hostname) || GOOGLE_SIGNIN.test(page.hostname) ? job.url : page.href;
      if (!askedSignin) {
        askedSignin = true;
        if (await waitForSignin(tabId, signInUrl, report)) {
          const after = (await chrome.tabs.get(tabId)).url;
          if (!isWizard(new URL(after)) && siteOf(hostOf(after)) === siteOf(hostOf(job.url))) await go(tabId, job.url);
          continue;
        }
      }
      return { tabId, signin: page.hostname, problem: `${page.hostname} wants you signed in: sign in there once in Brave` };
    }
    const { next, page } = screen;
    if (!next) return { tabId, ...screen, indeedListing };
    if (next.problem) return { tabId, problem: next.problem };
    const key = `${page.href}|${next.url || next.label}`;
    if (visited.has(key)) return { tabId, problem: await pageProblem(tabId, 'Apply opened the same step again') };
    visited.add(key);
    if (next.url) {
      await go(tabId, next.url);
    } else {
      const destination = await followButton(tabId, next.click, true);
      if (destination == null) return { tabId, problem: await pageProblem(tabId, 'Apply opened no application page') };
      tabId = destination;
    }
  }
  return { tabId, problem: await pageProblem(tabId, 'The application had too many redirects') };
}

async function applyJob({ job, cover, allowSubmit, cvUrl }, report) {
  const result = { at: Date.now(), url: null, filled: 0, resume: false, needs: [], submitted: false };
  const fail = (problem, status = 'needs-you') => ({ status, result: { ...result, problem } });
  try {
    let found = await findForm(await workTab(), job, cover, report);
    for (let redirects = 0; found.wizard; redirects++) {
      if (redirects >= 3) return fail('The application switched sites too many times');
      const out = await wizardApply(found.tabId, job, cover, allowSubmit, report, result, fail, found.indeedListing);
      if (out.destination == null) return out;
      found = await findForm(out.destination, job, cover, report, null);
    }
    const { tabId, frameId } = found;
    result.url = (await chrome.tabs.get(tabId).catch(() => null))?.url ?? null;
    if (found.verify) return { ...fail(found.problem, 'verify'), host: found.verify };
    if (found.signin) return { ...fail(found.problem, 'signin'), host: found.signin };
    if (frameId == null) return fail(found.problem);
    const isNamed = async () => {
      const info = await run(tabId, pageInfo, [], frameId);
      const top = frameId === 0 ? '' : (await run(tabId, pageInfo).catch(() => null))?.text;
      return jobNamed(`${info?.text ?? ''} ${top ?? ''}`, job.title);
    };
    if (!(await isNamed())) return fail("Couldn't confirm this form is for this job");
    if (found.plan.captcha) return fail('The form has a CAPTCHA');

    // The CV first: some forms read it and fill fields themselves, which are then checked against the CV.
    if (found.plan.resume) {
      const cv = await loadCv(cvUrl);
      result.resume = !!(await run(tabId, attachFile, [found.plan.resume, cv.base64, cv.name], frameId));
      await sleep(3_000);
    }
    const plan = await run(tabId, planForm, [{ facts: APPLICANT, cover }], frameId);
    if (!plan?.found) return fail('The form changed while it was being filled');
    await run(tabId, fillFields, [plan.plan], frameId);
    result.filled = plan.plan.length;
    await sleep(600);

    const checks = (await run(tabId, checkForm, [plan.plan], frameId)) ?? [];
    // A required question left blank also fails validation; list it once.
    const needs = [...plan.needs, ...checks.filter((c) => !plan.needs.some((n) => c.startsWith(n)))];
    const info = await run(tabId, pageInfo, [], frameId);
    if (!result.resume && info?.asksResume) needs.push('Resume upload (no file field the robot could use)');
    result.needs = [...new Set(needs)].slice(0, 12);

    if (plan.captcha) return fail('The form has a CAPTCHA');
    if (plan.login) return fail('The form asks you to sign in');
    if (!(await isNamed())) return fail("Couldn't confirm this form is for this job");
    if (result.needs.length) return fail('Some questions need your answer');
    const ready = await poll(async () => {
      const latest = await run(tabId, planForm, [{ facts: APPLICANT, cover }], frameId).catch(() => null);
      return latest?.submit || latest?.needs.length || latest?.captcha || latest?.login ? latest : null;
    });
    if (ready?.needs.length) {
      result.needs = ready.needs.slice(0, 12);
      return fail('Some questions need your answer');
    }
    if (ready?.captcha || ready?.login || ready?.plan.length) return fail('The form changed while it was being filled');
    if (!ready?.submit) return fail(await pageProblem(tabId, "Couldn't find an enabled Submit button"));
    if (ready.resume && !ready.resumeAttached) {
      result.resume = false;
      result.needs = ['Resume'];
      return fail('The site did not keep the attached CV');
    }
    if (!allowSubmit) return fail('Filled. Auto-submit is off: check it and press Submit');
    if (!(await isNamed())) return fail("Couldn't confirm this form is for this job");
    return await submitOnce(tabId, frameId, ready.submit, report, result, fail);
  } catch (err) {
    return fail(`Robot error: ${String(err?.message || err).split('\n')[0].slice(0, 160)}`);
  }
}

/** Everything checks out: press Submit once, then wait for the site to confirm. */
async function submitOnce(tabId, frameId, submitId, report, result, fail) {
  const frames = frameId === 0 ? [0] : [frameId, 0];
  const readOutcomes = () => Promise.all(frames.map((id) => run(tabId, submitOutcome, [], id).catch(() => 'unknown')));
  if ((await readOutcomes()).includes('ok')) return fail('The page already shows an application confirmation. Check before applying again');
  report({ submitting: true });
  const clicked = await run(tabId, clickMarked, [`[data-gw="${submitId}"]`], frameId).catch(() => null);
  if (clicked === false) return fail('The Submit button changed before it could be clicked');
  let outcome = 'unknown';
  for (let i = 0; i < 30 && outcome !== 'ok'; i++) {
    await sleep(1_000);
    const observed = await readOutcomes();
    if (observed.includes('ok')) outcome = 'ok';
    else if (observed.includes('error')) outcome = 'error';
  }
  result.url = (await chrome.tabs.get(tabId).catch(() => null))?.url ?? result.url;
  if (outcome === 'ok') return { status: 'applied', result: { ...result, submitted: true } };
  // Never pressed twice: if it can't confirm, Gene checks before anything else happens.
  return fail(
    outcome === 'error' ? 'The form showed an error after Submit' : "Pressed Submit but couldn't confirm it went through: check before applying again",
  );
}

/** A board's own apply flow (Indeed, JobStreet): one step at a time until "Submit application". */
const isWizard = (url) =>
  /(^|\.)smartapply\.indeed\.com$/i.test(url.hostname) || (/(^|\.)jobstreet\.com$/i.test(url.hostname) && /^\/job\/\d+\/apply/.test(url.pathname));

async function wizardApply(tabId, job, cover, allowSubmit, report, result, fail, indeedListing) {
  for (let step = 0; step < MAX_STEPS; step++) {
    const readStep = async () => {
      const tab = await chrome.tabs.get(tabId);
      if (tab.pendingUrl || !/^https?:/.test(tab.url || '')) return null;
      result.url = tab.url;
      const page = new URL(tab.url);
      if (!isWizard(page) || SIGNIN_PATH.test(page.pathname) || (await challenged(tabId))) return { destination: tabId };
      const plan = await run(tabId, planForm, [{ facts: APPLICANT, cover, wizard: true }]).catch(() => null);
      if (plan?.login) return { destination: tabId };
      return plan?.hasStep || plan?.captcha ? { page, plan } : null;
    };
    const screen = await poll(readStep);
    if (screen?.destination != null) return screen;
    if (!screen) {
      if (await run(tabId, findNext).catch(() => null)) return { destination: tabId };
      return fail(await pageProblem(tabId, "Couldn't find Continue or Submit"));
    }
    const { plan } = screen;
    if (plan.captcha) return fail('The form has a CAPTCHA');
    if (plan.plan.length) {
      await run(tabId, fillFields, [plan.plan]);
      result.filled += plan.plan.length;
      await sleep(600);
    }
    const checks = plan.plan.length ? ((await run(tabId, checkForm, [plan.plan])) ?? []) : [];
    const needs = [...new Set([...plan.needs, ...checks.filter((c) => !plan.needs.some((n) => c.startsWith(n)))])];
    if (needs.length) {
      result.needs = needs.slice(0, 12);
      return fail('Some questions need your answer');
    }

    const ready = await poll(async () => {
      const latest = await readStep();
      return latest?.destination != null || latest?.plan?.submit || latest?.plan?.next || latest?.plan?.needs.length || latest?.plan?.captcha ? latest : null;
    });
    if (ready?.destination != null) return ready;
    if (ready?.plan.captcha) return fail('The form has a CAPTCHA');
    if (ready?.plan.needs.length) {
      result.needs = ready.plan.needs.slice(0, 12);
      return fail('Some questions need your answer');
    }
    if (ready?.plan.plan.length) return fail('The form changed while it was being filled');
    if (ready?.plan.submit) {
      const text = (await run(tabId, pageInfo))?.text ?? '';
      // Indeed's review can omit the title. Only trust this path after opening it from the matching listing.
      const indeedReview = indeedListing && ready.page.hostname === 'smartapply.indeed.com' && /^\/beta\/indeedapply\/form\/review-module\/?$/.test(ready.page.pathname);
      const jobstreetId = /(^|\.)jobstreet\.com$/i.test(new URL(job.url).hostname) && new URL(job.url).pathname.match(/^\/job\/(\d+)\/?$/)?.[1];
      const jobstreetReview = jobstreetId && ready.page.pathname.split('/')[2] === jobstreetId && /(^|\.)jobstreet\.com$/i.test(ready.page.hostname);
      if (!indeedReview && !jobstreetReview && !jobNamed(text, job.title)) return fail("Couldn't confirm this form is for this job");
      if (!allowSubmit) return fail('Filled. Auto-submit is off: check it and press Submit');
      return await submitOnce(tabId, 0, ready.plan.submit, report, result, fail);
    }
    if (!ready?.plan.next) return fail(await pageProblem(tabId, "Couldn't find an enabled Continue or Submit button"));
    const destination = await followButton(tabId, `[data-gw="${ready.plan.next}"]`);
    if (destination != null && destination !== tabId) return { destination };
    if (destination == null) {
      const errors = (await run(tabId, fieldErrors).catch(() => null)) ?? [];
      if (errors.length) {
        result.needs = errors;
        return fail('Some questions need your answer');
      }
      return fail(await pageProblem(tabId, 'The application stayed on the same step after attempting Continue'));
    }
  }
  return fail('The application had more steps than expected');
}

/* ------------------------------------------------------------------------------------------- */
/* Reading Indeed / JobStreet search pages (they have no public feed)                           */

const pause = () => sleep(2_000 + Math.random() * 2_000);

async function harvest({ board, urls, known }, report) {
  const tabId = await workTab();
  const found = new Map();
  const empty = [];
  for (const url of urls) {
    await go(tabId, url);
    const readSearch = async () => {
      if (await challenged(tabId)) return { verify: true };
      const cards = await run(tabId, readCards, [board]).catch(() => null);
      return cards?.length ? { cards } : null;
    };
    let page = await poll(readSearch, 10_000);
    if (page?.verify) {
      if (!(await waitForHuman(tabId, report))) {
        return { jobs: [...found.values()], problem: `${board} asked to verify you're human`, host: hostOf(url) };
      }
      page = await poll(readSearch, 10_000);
    }
    const cards = page?.cards ?? [];
    if (!cards.length) {
      const tab = await chrome.tabs.get(tabId);
      empty.push(`"${String(tab.title || '').slice(0, 60)}" at ${String(tab.url || '').slice(0, 80)}`);
    }
    for (const card of cards) {
      if (DEV_TITLE.test(card.title) && !found.has(card.sourceId)) found.set(card.sourceId, card);
    }
    await pause();
  }
  if (!found.size) return { jobs: [], problem: `No jobs read on ${board}. Pages seen: ${empty.slice(0, 2).join('; ') || 'none'}` };
  // Descriptions, for the CV match: only for jobs not read before, at most MAX_DETAILS a run.
  const skip = new Set(known);
  const detailDeadline = Date.now() + 5 * 60_000;
  let read = 0;
  for (const card of found.values()) {
    if (read >= MAX_DETAILS || Date.now() >= detailDeadline) break;
    if (skip.has(card.sourceId)) continue;
    read += 1;
    await go(tabId, card.url);
    if (await challenged(tabId)) break;
    const detail = await run(tabId, readDetail, [board, card.sourceId]).catch(() => null);
    if (detail) Object.assign(card, detail);
    await pause();
  }
  return { jobs: [...found.values()] };
}

/* ------------------------------------------------------------------------------------------- */
/* Messages from the Jobs tab                                                                    */

let busy = false;

const validJob = (msg) =>
  msg &&
  typeof msg.id === 'string' &&
  msg.job &&
  /^https?:\/\//.test(msg.job.url || '') &&
  typeof msg.job.title === 'string' &&
  typeof msg.cover === 'string' &&
  msg.cover.length < 5000 &&
  typeof msg.allowSubmit === 'boolean' &&
  /^https?:\/\//.test(msg.cvUrl || '');

// Only search pages of the two boards, a handful at a time.
const validHarvest = (msg) => {
  if (!msg || typeof msg.id !== 'string' || !Object.hasOwn(BOARD_HOSTS, msg.board)) return false;
  if (!Array.isArray(msg.urls) || !msg.urls.length || msg.urls.length > 8) return false;
  if (!Array.isArray(msg.known) || msg.known.length > 1000 || msg.known.some((k) => typeof k !== 'string')) return false;
  return msg.urls.every((u) => {
    try {
      const url = new URL(u);
      return url.protocol === 'https:' && BOARD_HOSTS[msg.board].test(url.hostname);
    } catch {
      return false;
    }
  });
};

chrome.runtime.onConnect.addListener((port) => {
  const origin = port.sender?.origin ?? (port.sender?.url ? new URL(port.sender.url).origin : '');
  if (port.name !== 'gw-autoapply' || !ALLOWED_ORIGINS.includes(origin)) return port.disconnect();
  port.onMessage.addListener(async (msg) => {
    if (msg?.type !== 'apply' && msg?.type !== 'harvest') return;
    const send = (data) => {
      try {
        port.postMessage({ id: msg.id, ...data });
      } catch {
        // the Jobs tab was closed
      }
    };
    if (!(msg.type === 'apply' ? validJob(msg) : validHarvest(msg))) return send({ type: 'result', status: 'invalid' });
    if (busy) return send({ type: 'result', status: 'busy' });
    busy = true;
    const report = (progress) => send({ type: 'progress', ...progress });
    try {
      if (msg.type === 'apply') {
        send({ type: 'result', ...(await applyJob(msg, report)) });
      } else {
        const out = await harvest(msg, report).catch((err) => ({ jobs: [], problem: String(err?.message || err).slice(0, 160) }));
        send({ type: 'result', status: 'harvested', ...out });
      }
    } finally {
      busy = false;
    }
  });
});

// Exported for the local test harness only.
export { applyJob, harvest };
