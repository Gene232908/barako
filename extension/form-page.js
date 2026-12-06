// Functions the extension injects into the application page with chrome.scripting.executeScript, which
// serializes each one: every function must be self-contained (no outside variables or helpers).
//
// planForm reads the form and decides, field by field, what to type. It only answers a field when its label
// clearly asks for one of the CV facts; anything sensitive (salary, visa, consent, demographics, legal…) or
// unknown is never answered, and if it's required, it goes into `needs`, which stops the submit.
//
// `wizard` is for a board's own multi-step apply flow (Indeed, JobStreet): the profile there already holds the CV,
// so file fields are left alone, every question not marked "optional" counts as required, and instead of one
// Submit the step offers either "Continue" (`next`) or the final "Submit application" (`submit`).

/** Finds application controls and the CV-backed fields that can be filled. */
export function planForm({ facts, cover, wizard = false }) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[_\-[\]().:*✱]+/g, ' ').replace(/\s+/g, ' ').trim();
  const visible = (el) => {
    if (!(el instanceof Element)) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
  };
  // File inputs and custom-styled checkboxes are often hidden on purpose; judge them by their wrapper.
  const shown = (el) => visible(el) || (el.parentElement && visible(el.parentElement)) || (el.labels && [...el.labels].some(visible));
  const textOf = (el) => (el ? (el.innerText || el.textContent || '').replace(/[​-‍⁠﻿]/g, '').replace(/\s+/g, ' ').trim() : '');

  const labelOf = (el) => {
    const bits = [];
    const aria = el.getAttribute('aria-label');
    if (aria) bits.push(aria);
    for (const id of (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)) bits.push(textOf(document.getElementById(id)));
    if (el.labels) for (const l of el.labels) bits.push(textOf(l));
    if (!bits.join('').trim()) {
      let p = el.parentElement;
      for (let i = 0; i < 4 && p; i++, p = p.parentElement) {
        const l = p.querySelector('label, legend, [class*="label" i], [class*="question" i]');
        if (l && textOf(l)) {
          bits.push(textOf(l));
          break;
        }
      }
    }
    if (!bits.join('').trim()) bits.push(el.getAttribute('placeholder') || '');
    return bits.join(' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  };
  const describe = (el) => norm(`${labelOf(el)} ${el.getAttribute('placeholder') || ''} ${el.name || ''} ${el.id || ''} ${el.getAttribute('autocomplete') || ''}`);
  const isRequired = (el, label) =>
    el.required || el.getAttribute('aria-required') === 'true' || /[*✱]|\(required\)|required/i.test(label);

  // Never answered by the robot, whatever the CV says.
  const SENSITIVE =
    /salary|compensation|\bpay\b|\brates?\b|expect|visa|sponsor|authori[sz]|eligib|legally|legal (right|status|requirement)|citizen|gender|\bsex\b|race|ethnic|hispanic|veteran|disab|pronoun|birth|\bage\b|criminal|convict|background|consent|agree|acknowledg|certif|attest|declar|privacy|terms|gdpr|notice period|start date|availab|years? of|experience|referr|hear about|how did you|relocat|clearance|signature|ssn|social security|national id|passport|\btax\b|bank|password|street|address line|postal|zip|religio|marital|photo|cover letter (file|upload)|security question/;

  const RULES = [
    ['firstName', /first name|given name|forename|\bfname\b/],
    ['lastName', /last name|surname|family name|\blname\b/],
    ['preferredName', /preferred (first )?name|nickname/],
    ['email', /e ?mail/],
    ['phone', /phone|mobile|\bcell\b|telephone|\btel\b/],
    ['linkedin', /linked ?in/],
    ['github', /github/],
    ['portfolio', /portfolio|personal (web)?site|website|homepage|\bblog\b|\burl\b/],
    ['timezone', /time ?zone/],
    ['country', /country/],
    ['city', /\bcity\b|\btown\b/],
    ['location', /location|where are you (based|located)|based in|current residence|\bresidence\b/],
    ['currentCompany', /current (company|employer)|company name|\bemployer\b/],
    ['currentTitle', /current (job )?(title|role|position)|job title|headline/],
    ['school', /\bschool\b|university|college|institution/],
    ['degree', /\bdegree\b/],
    ['fullName', /full name|your name|legal name|candidate name|^name$|^name\b|\bname$/],
  ];
  const COVER = /cover (letter|note)|why .*(you|join|interested|apply|role|position|company)|motivation|introduce yourself|tell us about yourself|additional information|anything else|message (to|for)|a note/;

  const fields = [...document.querySelectorAll('input, textarea, select')].filter(
    (el) => !el.disabled && !el.readOnly && el.type !== 'hidden' && el.type !== 'submit' && el.type !== 'button' && el.type !== 'reset' && el.type !== 'search',
  );
  const emails = fields.filter((el) => (el.type === 'email' || /e ?mail/.test(describe(el))) && visible(el));
  const login = fields.some((el) => el.type === 'password' && visible(el));
  const captcha = [...document.querySelectorAll('iframe')].some(
    (f) => /recaptcha\/(?:api2|enterprise)\/(?:anchor|bframe)|hcaptcha\.com|challenges\.cloudflare\.com/.test(f.src) &&
      visible(f) && !f.closest('.grecaptcha-badge, [aria-hidden="true"], [inert]') &&
      (f.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) ?? true),
  );
  const action = /^(submit( (my|your))? application|send( (my|your))? application|apply( now)?|submit & apply)$/i;
  const controls = 'button, input[type="submit"], input[type="button"], [role="button"]';
  const buttonText = (b) => textOf(b) || b.value || b.getAttribute('aria-label') || '';
  const enabled = (b) => visible(b) && !b.matches(':disabled, [aria-disabled="true"]') && !b.closest('[inert], [aria-hidden="true"]');
  const application = emails.map((email) => email.closest('form') || email.closest('main') || document.body).find((scope) => {
    const context = scope.closest('section') || scope;
    return fields.some((el) => scope.contains(el) && el.type === 'file' && /resume|\bcv\b|curriculum/.test(describe(el))) ||
      [...scope.querySelectorAll(controls)].some((button) => visible(button) && action.test(buttonText(button))) ||
      [...context.querySelectorAll('h1, h2, h3, legend')].some((heading) => /^(apply\b|(?:job |employment )?application\b)/i.test(textOf(heading)));
  });
  const result = { found: !!application || wizard, plan: [], needs: [], resume: null, resumeAttached: false, submit: null, next: null, captcha, login };
  if (!result.found) return result;

  const CONTINUE = /^(continue(?: to .{1,70})?|save (and|&) continue|review(?: (?:my |your )?application)?|proceed(?: to .{1,70})?)$/i;
  const NEXT = /^(next(?: step| to .{1,70})?)$/i;
  const FINAL = /^(submit( (my|your))? application|send( (my|your))? application|submit|submit & apply)$/i;
  const resumeOptions = wizard && [...document.querySelectorAll(controls)].some((button) => visible(button) && /^resume options$/i.test(buttonText(button)));
  const stepButtons = wizard
    ? [...document.querySelectorAll(`${controls}, a`)].filter((b) => visible(b) && !b.closest('[inert], [aria-hidden="true"]'))
    : [];
  const finals = stepButtons.filter((button) => FINAL.test(buttonText(button)));
  const continues = stepButtons.filter((button) => CONTINUE.test(buttonText(button)));
  // The resume preview also has a button named Next. Prefer the application's Continue.
  const nexts = continues.length ? continues : stepButtons.filter((button) => NEXT.test(buttonText(button)) && !(resumeOptions && /^next$/i.test(buttonText(button))));
  const actions = finals.length ? finals : nexts;
  result.hasStep = actions.length > 0;
  const primary = actions.find((button) => enabled(button) && button.type === 'submit' && button.form) || actions.find(enabled) || actions[0];
  const form = wizard ? primary?.form || primary?.closest('form') || document.querySelector('main, [role="main"]') || document.body : application;
  // In a board's wizard anything not marked optional is treated as required: unanswered, it stops the robot.
  const optional = (label) => /optional/i.test(label);
  let n = 0;
  const mark = (el) => {
    const id = `gw${Date.now().toString(36)}${n++}`;
    el.setAttribute('data-gw', id);
    return id;
  };
  const seenGroups = new Set();

  const formFields = form.tagName === 'FORM' ? [...form.elements] : [...form.querySelectorAll('input, textarea, select')];
  for (const el of formFields) {
    if (!fields.includes(el)) continue;
    const label = labelOf(el) || el.name || 'Unnamed field';
    const d = describe(el);
    const explicitlyRequired = isRequired(el, label);
    const viewerPage = resumeOptions && !explicitlyRequired && el.tagName === 'INPUT' &&
      /^(?:go to )?(?:(?:pdf|resume|preview) )?page(?: number| index)?$/i.test(label);
    if (viewerPage) continue;
    const required = explicitlyRequired || (wizard && !optional(label));

    if (el.type === 'file') {
      if (wizard) continue;
      if (!shown(el)) continue;
      if (/resume|\bcv\b|curriculum/.test(d) && !result.resume) {
        result.resume = mark(el);
        result.resumeAttached = !!el.files?.length;
      } else if (required && !el.files?.length) result.needs.push(label);
      continue;
    }
    if (el.type === 'radio' || el.type === 'checkbox') {
      const key = el.name || label;
      if (seenGroups.has(key)) continue;
      seenGroups.add(key);
      const group = el.name ? formFields.filter((member) => member.type === el.type && member.name === el.name && fields.includes(member)) : [el];
      const groupLabel = textOf(el.closest('fieldset')?.querySelector('legend')) || label;
      const groupRequired = group.some((g) => g.required || g.getAttribute('aria-required') === 'true') || /[*✱]|required/i.test(textOf(el.closest('fieldset')?.querySelector('legend')));
      const mustAnswer = groupRequired || (wizard && el.type === 'radio' && !optional(groupLabel || label));
      if (mustAnswer && !group.some((g) => g.checked) && group.some(shown)) result.needs.push(groupLabel || label);
      continue;
    }
    if (!visible(el)) continue;
    // Custom dropdowns (react-select and friends) need clicks the robot doesn't guess at.
    if (el.getAttribute('role') === 'combobox' || el.getAttribute('aria-autocomplete')) {
      if (required && !el.value) result.needs.push(label);
      continue;
    }
    let kind = null;
    if (!SENSITIVE.test(d)) {
      if (el.type === 'email') kind = 'email';
      else if (el.type === 'tel') kind = 'phone';
      else kind = RULES.find(([, re]) => re.test(d))?.[0] ?? null;
      if (!kind && el.tagName === 'TEXTAREA' && COVER.test(d)) kind = 'cover';
    } else if (el.tagName === 'TEXTAREA' && /cover (letter|note)/.test(d) && !/upload|file/.test(d)) {
      kind = 'cover';
    }
    const value = kind === 'cover' ? cover : kind ? facts[kind] : null;

    if (el.tagName === 'SELECT') {
      const opts = [...el.options];
      const pick = kind === 'country' ? opts.find((o) => /philippines/i.test(o.text)) : null;
      const empty = !el.value || /select|choose|^\s*$|^-+$/i.test(el.options[el.selectedIndex]?.text || '');
      if (pick && empty) result.plan.push({ id: mark(el), label, kind, value: pick.value, tag: 'select' });
      else if (required && empty) result.needs.push(label);
      continue;
    }
    const current = String(el.value || '').trim();
    if (current) {
      // Filled by the site (often from reading the CV): fix it if it isn't exactly the CV fact.
      const same = kind === 'phone' ? current.replace(/\D/g, '').slice(-9) === String(value).replace(/\D/g, '').slice(-9) : current === value;
      if (value && !same && kind !== 'cover') result.plan.push({ id: mark(el), label, kind, value, tag: el.tagName.toLowerCase() });
      continue;
    }
    if (value) result.plan.push({ id: mark(el), label, kind, value, tag: el.tagName.toLowerCase() });
    else if (required) result.needs.push(label);
  }

  if (wizard) {
    if (finals.filter(enabled).length === 1) result.submit = mark(finals.find(enabled));
    else if (!finals.length && primary && enabled(primary)) result.next = mark(primary);
    return result;
  }

  // The form's own submit button: exactly one clear candidate, or none (then the robot won't submit).
  const buttons = [...form.querySelectorAll(controls)].filter(enabled);
  const typed = buttons.filter((b) => (b.type || '').toLowerCase() === 'submit' && /submit|apply|send/i.test(b.value || textOf(b)));
  const named = buttons.filter((b) => /^(submit|send)$/i.test(buttonText(b)) || action.test(buttonText(b)));
  const candidates = typed.length ? typed : named;
  if (candidates.length === 1) result.submit = mark(candidates[0]);
  return result;
}

/** Reads the form again after filling: every planned value must be in place and no required field empty. */
export function checkForm(planned) {
  const textOf = (el) => (el ? (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim() : '');
  const problems = [];
  for (const p of planned) {
    const el = document.querySelector(`[data-gw="${p.id}"]`);
    if (!el) {
      problems.push(`${p.label} (field disappeared)`);
      continue;
    }
    const want = String(p.value).replace(/\s+/g, ' ').trim();
    const have = String(el.value ?? '').replace(/\s+/g, ' ').trim();
    // Phone inputs often reformat ("+63 976…" → "+639 76…"); compare digits for those.
    const same = p.kind === 'phone' ? want.replace(/\D/g, '').endsWith(have.replace(/\D/g, '').slice(-9)) && have.replace(/\D/g, '').length >= 9 : have === want;
    if (!same) problems.push(`${p.label} (didn't keep the value)`);
  }
  const form = document.querySelector('[data-gw]')?.closest('form');
  if (form && typeof form.checkValidity === 'function' && !form.checkValidity()) {
    // Radio and checkbox groups are already reported by planForm, under their question.
    const bad = [...form.querySelectorAll(':invalid')].filter((el) => !['FORM', 'FIELDSET'].includes(el.tagName) && el.type !== 'radio' && el.type !== 'checkbox').slice(0, 5);
    for (const el of bad) problems.push(`${(el.labels && textOf(el.labels[0])) || el.getAttribute('aria-label') || el.name || 'A field'} (not valid)`);
  }
  return problems;
}

/** After pressing submit: 'ok' when the page confirms, 'error' when it shows form errors, else 'unknown'. */
export function submitOutcome() {
  const text = (document.body?.innerText || '').slice(0, 30000);
  if (/thank(?:s| you) for (?:applying|submitting your application)\b|\bapplication (?:was |has been |is )?(?:successfully )?(?:submitted|received|sent)\b|we(?:['’]ve| have) received your application|\bsuccessfully applied\b|\byour application is (?:in[.!\n]|on its way\b)/i.test(text)) return 'ok';
  const errors = [...document.querySelectorAll('[class*="error" i], [role="alert"], [aria-invalid="true"]')].filter(
    (el) => el.getBoundingClientRect().height > 0 && /required|invalid|please|error|must|can't be blank|cannot be blank/i.test(el.textContent || el.getAttribute('aria-invalid') || ''),
  );
  if (errors.length) return 'error';
  return 'unknown';
}

/** A "verify you are human" page (Cloudflare and the like). Only a person may answer it. */
export function isChallenged() {
  return (
    /^(just a moment|attention required|checking your browser)/i.test(document.title) ||
    /performing security verification|verify you are human|checking (if the site connection is secure|your browser)/i.test(
      (document.body?.innerText || '').slice(0, 3000),
    )
  );
}

/** The page's text, title and whether it mentions a resume: used to check the form is for this job. */
export function pageInfo() {
  const text = `${document.title} ${(document.body?.innerText || '').slice(0, 20000)}`;
  return { text, asksResume: /resume|\bcv\b/i.test(text), password: !!document.querySelector('input[type="password"]') };
}

/**
 * The next step towards the form: an "Apply" link (preferably to another site), or a safe "Apply" button
 * (outside any form and not a submit button, so it can only open the form, never send anything).
 */
export function findNext() {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1 && getComputedStyle(el).visibility !== 'hidden' &&
      !el.matches(':disabled, [aria-disabled="true"]') && !el.closest('[inert], [aria-hidden="true"]');
  };
  const label = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/[​-‍⁠﻿]/g, '').replace(/\s+/g, ' ').trim();
  const here = new URL(location.href);
  const board = /(^|\.)(jobstreet|indeed)\.com$/i.test(here.hostname);
  const embeds = [...document.querySelectorAll('iframe[src]')].filter((f) => visible(f) && /^https?:/i.test(f.src));
  const indeed = embeds.find((f) => new URL(f.src).hostname === 'smartapply.indeed.com');
  if (indeed) return { url: indeed.src };
  const apply = /^(apply|apply now|apply externally|apply for (this )?(job|position|role)|apply (on|via|with|at|through) .+|apply to .+|i['’]?m interested|quick apply|easy apply)(\s*↗)?$/i;
  const candidates = [...document.querySelectorAll('a[href], button, input[type="button"], [role="button"]')].filter(
    (el) => visible(el) && (apply.test(label(el)) || apply.test(el.getAttribute('aria-label') || '')) &&
      (el.matches('a[href]') || (board && el.matches('button[type="button"], input[type="button"]')) ||
        (!el.closest('form') && (el.getAttribute('type') || '').toLowerCase() !== 'submit')),
  );
  const companyApply = /^(apply (?:on|via|at|through) .*(?:company|employer)|apply externally)/i;
  const ordered = board ? [...candidates].sort((a, b) => Number(companyApply.test(label(b))) - Number(companyApply.test(label(a)))) : candidates;
  let mail = false;
  for (const el of ordered) {
    if (el.matches('a[href]')) {
      if (/^mailto:/i.test(el.href)) {
        mail = true;
        continue;
      }
      if (/^https?:/i.test(el.href) && el.href.split('#')[0] !== here.href.split('#')[0]) return { url: el.href };
      if (!/^https?:/i.test(el.href) && !/^javascript:/i.test(el.href)) continue;
    }
    document.querySelector('[data-gw-next]')?.removeAttribute('data-gw-next');
    el.setAttribute('data-gw-next', '1');
    return { click: '[data-gw-next="1"]', label: label(el) };
  }
  if (mail) return { problem: 'This job applies by email' };
  const embed = embeds.find((f) => /greenhouse\.io\/.*(embed|job_app)|lever\.co|ashbyhq\.com|workable\.com/.test(f.src));
  if (embed) return { url: embed.src };
  return null;
}

/** Types the planned values the way a person would, so React/Vue forms see the change. */
export function fillFields(items) {
  let done = 0;
  for (const p of items) {
    const el = document.querySelector(`[data-gw="${p.id}"]`);
    if (!el) continue;
    el.focus();
    if (el.tagName === 'SELECT') {
      el.value = p.value;
    } else {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, p.value);
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
    el.blur();
    done += 1;
  }
  return done;
}

/** Puts the CV PDF into the form's file field, as if it had been chosen in the file picker. */
export function attachFile(id, base64, name) {
  const el = document.querySelector(`[data-gw="${id}"]`);
  if (!el) return false;
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], name, { type: 'application/pdf' }));
  el.files = transfer.files;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return el.files.length === 1;
}

/** The labels of the buttons and links a person can see: to know a step has loaded, and to report what was there. */
export function buttonLabels() {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const text = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/[​-‍⁠﻿]/g, '').replace(/\s+/g, ' ').trim();
  const labels = [...document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"], main a')].filter(visible).map(text);
  return [...new Set(labels.filter(Boolean).map((label) => label.slice(0, 70)))].slice(0, 60);
}

/** Identifies the current step of a multi-step form: its address and headings. */
export function stepSignature() {
  const scope = document.querySelector('main') || document.body;
  const elements = [...(scope?.querySelectorAll('h1, h2, h3, legend, label, button, input:not([type="hidden"]), select, textarea') || [])];
  const shape = elements.filter((el) => el.getBoundingClientRect().height > 0).map(
    (el) => [el.tagName, el.name, el.type, el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.textContent?.trim().slice(0, 100)].join(':'),
  );
  return `${location.href}|${shape.join('|').slice(0, 5000)}`;
}

/** What the page marks as wrong or missing (after a step refused to move on). */
export function fieldErrors() {
  const t = (el) => (el ? (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim() : '');
  const out = [];
  for (const el of document.querySelectorAll('[aria-invalid="true"]')) {
    const label = (el.labels && t(el.labels[0])) || el.getAttribute('aria-label') || el.name || '';
    if (label) out.push(label.slice(0, 120));
  }
  for (const el of document.querySelectorAll('[role="alert"], [class*="error" i]')) {
    const msg = t(el);
    if (msg && msg.length < 160 && el.getBoundingClientRect().height > 0) out.push(msg);
  }
  return [...new Set(out)].slice(0, 6);
}

/** Clicks the one element the robot marked (the "Apply" button, or the form's Submit). */
export function clickMarked(selector) {
  const el = document.querySelector(selector);
  if (!el || el.matches(':disabled, [aria-disabled="true"]') || el.closest('[inert], [aria-hidden="true"]')) return false;
  el.scrollIntoView({ block: 'center' });
  el.click();
  return true;
}

/** Reads a URL opened synchronously by Apply so it can be loaded in the work tab. */
export function clickApply(selector) {
  const el = document.querySelector(selector);
  if (!el || el.matches(':disabled, [aria-disabled="true"]') || el.closest('[inert], [aria-hidden="true"]')) return { clicked: false };
  const originalOpen = window.open;
  let target = null;
  window.open = function (url, ...args) {
    try {
      const destination = url && new URL(url, location.href);
      if (/^https?:$/.test(destination?.protocol || '')) {
        target ??= destination.href;
        return null;
      }
    } catch {
      // Let the browser handle URLs that cannot be parsed here.
    }
    return originalOpen.call(this, url, ...args);
  };
  try {
    el.scrollIntoView({ block: 'center' });
    el.click();
    return { clicked: true, target };
  } finally {
    window.open = originalOpen;
  }
}
