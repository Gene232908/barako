// Job Hunter: pulls the latest remote developer jobs from public job APIs, keeps the ones that fit the CV,
// scores them, and stores the ranked list for the admin's Jobs tab (src/components/admin/JobsPanel.tsx).
// Used by api/jobs.js (admin "Refresh") and api/jobs-cron.js (daily).
//
// Firestore (admin-only through firestore.rules):
//   jobs/feed            the whole ranked list in one document, so the tab loads with a single read
//   jobs/profile         the CV profile the admin edits in the tab (skills, excluded words, Greenhouse boards)
//   jobs/lock            stops overlapping refreshes
//   jobs/harvest         Indeed / JobStreet listings the auto-apply extension read in Gene's browser (no public feed)
//   jobs_detail/{id}     a job's plain-text description, written once, read only when the job is opened
//   jobs_track/{id}      written by the tab (saved / applied / ...); read here so tracked jobs keep their details
//
// Every source is public and keyless. Their terms ask to credit them and link to the original listing, which the
// tab does on every job. Remotive asks for at most 4 calls a day, so it is fetched at most every 6 hours.
import { createHash } from 'node:crypto';
import { db } from './server.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FETCH_TIMEOUT_MS = 12_000;
const MAX_FEED = 350;
const MIN_SCORE = 30;
const KEEP_UNSEEN_MS = 4 * DAY; // a job missing from its source this long has most likely closed
const MAX_AGE_MS = 21 * DAY;
const MAX_DESCRIPTION = 8000;
const FEED_BYTES_LIMIT = 900_000; // Firestore documents cap at 1 MiB
const LOCK_MS = 90_000;
const MANUAL_COOLDOWN_MS = 2 * 60_000;
const UA = 'Mozilla/5.0 (compatible; GeneWagasJobFinder/1.0; +https://www.genemat.site)';

/* ------------------------------------------------------------------------------------------- */
/* Profile                                                                                       */

// From public/Gene-Wagas-CV.pdf. Weight 3 = core stack, 2 = solid, 1 = also knows.
export const DEFAULT_PROFILE = {
  skills: [
    { name: 'React', weight: 3 },
    { name: 'Next.js', weight: 3 },
    { name: 'TypeScript', weight: 3 },
    { name: 'JavaScript', weight: 3 },
    { name: 'Tailwind CSS', weight: 2 },
    { name: 'Node.js', weight: 2 },
    { name: 'PHP', weight: 2 },
    { name: 'MySQL', weight: 2 },
    { name: 'Supabase', weight: 2 },
    { name: 'Firebase', weight: 2 },
    { name: 'REST APIs', weight: 2 },
    { name: 'HTML', weight: 1 },
    { name: 'CSS', weight: 1 },
    { name: 'SQL', weight: 1 },
    { name: 'Bootstrap', weight: 1 },
    { name: 'Vite', weight: 1 },
    { name: 'Git', weight: 1 },
    { name: 'Figma', weight: 1 },
    { name: 'Vercel', weight: 1 },
    { name: 'Netlify', weight: 1 },
    { name: 'Java', weight: 1 },
    { name: 'Google Apps Script', weight: 1 },
    { name: 'Responsive design', weight: 1 },
    { name: 'UI/UX', weight: 1 },
    { name: 'SEO', weight: 1 },
    { name: 'AI features', weight: 1 },
  ],
  exclude: [],
  greenhouse: [],
};

// How each known skill shows up in job text. Unknown (custom) skills match their own name as a whole word.
const ALIASES = {
  react: ['react', 'react\\.js', 'reactjs'],
  'next.js': ['next\\.js', 'nextjs', 'next js'],
  typescript: ['typescript'],
  javascript: ['javascript', 'es6', 'ecmascript'],
  'tailwind css': ['tailwind(?:\\s*css)?'],
  'node.js': ['node(?:\\.?js)?', 'express(?:\\.js)?'],
  php: ['php'],
  mysql: ['mysql'],
  supabase: ['supabase'],
  firebase: ['firebase', 'firestore'],
  'rest apis': ['rest(?:ful)?\\s*apis?', 'restful', 'api integrations?'],
  html: ['html5?'],
  css: ['css3?', 'sass', 'scss'],
  sql: ['sql'],
  bootstrap: ['bootstrap'],
  vite: ['vite'],
  git: ['git', 'github', 'gitlab'],
  figma: ['figma'],
  vercel: ['vercel'],
  netlify: ['netlify'],
  java: ['java'],
  'google apps script': ['(?:google\\s+)?apps\\s+script'],
  'responsive design': ['responsive'],
  'ui/ux': ['ui/ux', 'ux', 'user experience'],
  seo: ['seo'],
  'ai features': ['openai', 'llms?', 'gpt', 'ai[- ]powered', 'generative ai', 'ai integrations?'],
};

// Tech a listing may ask for that the CV doesn't have: shown as "missing", and lowers the skills score.
const OTHER_TECH = {
  Python: 'python',
  Django: 'django',
  'Ruby on Rails': 'ruby|rails',
  Go: 'golang|go(?= developer| engineer|lang)',
  Rust: 'rust',
  'C#/.NET': 'c#|\\.net|dotnet|asp\\.net',
  'C++': 'c\\+\\+',
  Kotlin: 'kotlin',
  Swift: 'swift',
  Flutter: 'flutter',
  'React Native': 'react native',
  Vue: 'vue(?:\\.js)?',
  Angular: 'angular',
  Svelte: 'svelte',
  Laravel: 'laravel',
  AWS: 'aws|amazon web services',
  GCP: 'gcp|google cloud',
  Azure: 'azure',
  Docker: 'docker',
  Kubernetes: 'kubernetes|k8s',
  GraphQL: 'graphql',
  PostgreSQL: 'postgres(?:ql)?',
  MongoDB: 'mongo(?:db)?',
  Redis: 'redis',
  Terraform: 'terraform',
  Elixir: 'elixir',
  Scala: 'scala',
};

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Whole-word match that also works around symbols like "C#", "Next.js" or "UI/UX".
const wordRe = (pattern) => new RegExp(`(?<![\\w.#+-])(?:${pattern})(?![\\w#+]|\\.\\w)`, 'i');

const cleanProfile = (raw) => {
  const p = raw && typeof raw === 'object' ? raw : {};
  const skills = Array.isArray(p.skills)
    ? p.skills
        .filter((s) => s && typeof s.name === 'string' && s.name.trim())
        .slice(0, 80)
        .map((s) => ({ name: s.name.trim().slice(0, 40), weight: Math.min(3, Math.max(1, Math.round(Number(s.weight) || 1))) }))
    : DEFAULT_PROFILE.skills;
  const words = (list) =>
    Array.isArray(list) ? list.filter((w) => typeof w === 'string' && w.trim()).map((w) => w.trim().slice(0, 60)).slice(0, 50) : [];
  return {
    skills: skills.length ? skills : DEFAULT_PROFILE.skills,
    exclude: words(p.exclude),
    // Greenhouse board slugs only: the fetched URL is built here, never taken from the admin as a URL.
    greenhouse: words(p.greenhouse)
      .map((s) => s.toLowerCase())
      .filter((s) => /^[a-z0-9][a-z0-9-]{0,60}$/.test(s))
      .slice(0, 15),
  };
};

const compileProfile = (profile) => ({
  skills: profile.skills.map((s) => {
    const key = s.name.toLowerCase();
    const patterns = ALIASES[key] ?? [escapeRe(key)];
    return { name: s.name, weight: s.weight, re: wordRe(patterns.join('|')) };
  }),
  other: Object.entries(OTHER_TECH)
    // A tech the admin added to their own skills is not "missing".
    .filter(([name]) => !profile.skills.some((s) => s.name.toLowerCase() === name.toLowerCase()))
    .map(([name, pattern]) => ({ name, re: wordRe(pattern) })),
  exclude: profile.exclude.length ? wordRe(profile.exclude.map(escapeRe).join('|')) : null,
});

/* ------------------------------------------------------------------------------------------- */
/* Text helpers                                                                                  */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', bull: '•', middot: '·', eacute: 'é', copy: '©', reg: '®', trade: '™' };
export const decodeEntities = (s) =>
  String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    }
    return ENTITIES[code.toLowerCase()] ?? m;
  });

/** HTML (or entity-encoded HTML) → readable plain text. The tab renders it as text, never as HTML. */
export const htmlToText = (html) => {
  let s = String(html ?? '');
  if (/&lt;\/?[a-z]/i.test(s)) s = decodeEntities(s);
  s = s
    .replace(/<(script|style|noscript|iframe)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n• ')
    .replace(/<\/(p|div|li|ul|ol|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(s)
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\n+•/g, '\n•')
    .trim();
};

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const oneLine = (s, n = 160) => clip(decodeEntities(String(s ?? '')).replace(/\s+/g, ' ').trim(), n);
const safeUrl = (u) => {
  try {
    const url = new URL(String(u ?? ''));
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
};
const toMs = (v) => {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  // Remotive dates have no zone; they are UTC.
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(v) ? `${v}Z` : v);
  return Number.isFinite(ms) ? ms : null;
};
const norm = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/\b(inc|llc|ltd|gmbh|corp|co|limited|technologies|technology)\b\.?/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const jobType = (raw) => {
  const s = String(Array.isArray(raw) ? raw.join(' ') : raw ?? '').toLowerCase();
  if (/intern/.test(s)) return 'Internship';
  if (/freelanc/.test(s)) return 'Freelance';
  if (/contract|contractor|temporary/.test(s)) return 'Contract';
  if (/part[\s_-]?time/.test(s)) return 'Part-time';
  if (/full[\s_-]?time|permanent/.test(s)) return 'Full-time';
  return null;
};

const money = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n)));
const salaryText = (min, max, currency, period) => {
  const lo = Number(min) || 0;
  const hi = Number(max) || 0;
  if (!lo && !hi) return null;
  const cur = String(currency || 'USD').toUpperCase();
  const sign = cur === 'USD' ? '$' : cur === 'EUR' ? '€' : cur === 'GBP' ? '£' : `${cur} `;
  const per = /hour/i.test(period) ? '/hr' : /month/i.test(period) ? '/mo' : /year|annual/i.test(period) || (hi || lo) >= 10000 ? '/yr' : '';
  const range = lo && hi && lo !== hi ? `${money(lo)}–${money(hi)}` : money(hi || lo);
  return `${sign}${range}${per}`;
};

/* ------------------------------------------------------------------------------------------- */
/* Location: can someone in the Philippines take it?                                            */

const PH_RE = /philippines|\bph\b|manila|\bapac\b|asia|south\s*east\s*asia|\bsea\b/i;
const WORLD_RE = /anywhere|worldwide|world\s*wide|global|international|all countries|remote\s*\(?\s*any/i;
const RESTRICTED_RE =
  /\b(us|usa|u\.s\.a?|united states|america|americas|north america|canada|uk|u\.k\.|united kingdom|england|ireland|europe|european|eu|emea|eea|latam|latin america|south america|germany|deutschland|france|spain|portugal|italy|netherlands|belgium|poland|romania|switzerland|austria|sweden|norway|denmark|finland|brazil|mexico|argentina|colombia|chile|india|pakistan|australia|new zealand|israel|turkey|africa|nigeria|kenya|japan|china|singapore only|cet|est|pst|cst)\b/i;

/** 'ph' (open to PH / Asia), 'worldwide', 'restricted' (other countries only) or 'unknown'. */
export const eligibilityOf = (location) => {
  const s = String(location ?? '').trim();
  if (!s) return 'unknown';
  if (PH_RE.test(s)) return 'ph';
  if (WORLD_RE.test(s)) return 'worldwide';
  if (RESTRICTED_RE.test(s)) return 'restricted';
  return 'unknown';
};

/* ------------------------------------------------------------------------------------------- */
/* Scoring                                                                                       */

const DEV_TITLE_RE =
  /develop|engineer|programmer|coder|front[\s-]?end|back[\s-]?end|full[\s-]?stack|fullstack|\bweb\b|react|next\.?js|node|typescript|javascript|php|wordpress|shopify|software/i;
const NON_DEV_TITLE_RE =
  /\b(sales|account (executive|manager)|marketing|marketer|recruit\w*|talent|customer|support|success|copywriter|writer|content|editor|manager|management|scrum master|human resources|\bhr\b|accountant|bookkeep\w*|finance|legal|nurse|teacher|tutor|instructor|data entry|virtual assistant|assistant|sdr|bdr|consultant|business analyst|solutions? engineer|sales engineer|pre-?sales|mechanical|electrical|civil|hardware|chemical|manufacturing|field|technician|operator|driver|electrician|biomedical)\b/i;
const OTHER_STACK_TITLE_RE =
  /python|django|ruby|rails|golang|\bgo\b|rust|\.net|c#|c\+\+|scala|elixir|kotlin|swift|\bios\b|android|flutter|react native|data|machine learning|\bml\b|\bai\b engineer|devops|\bsre\b|site reliability|platform|infrastructure|cloud|security|\bqa\b|test|automation|salesforce|sap\b|abap|embedded|firmware|blockchain|solidity|unity|game|mainframe|cobol|network/i;
const WEB_TITLE_RE = /react|next\.?js|front[\s-]?end|full[\s-]?stack|fullstack|web (developer|engineer|dev)|javascript|typescript|node/i;
const ADJACENT_TITLE_RE = /wordpress|php|laravel|shopify|ui engineer|web\b/i;

const titleScore = (title) => {
  const web = WEB_TITLE_RE.test(title);
  const other = OTHER_STACK_TITLE_RE.test(title);
  if (web && !other) return 100;
  if (web) return 70;
  if (ADJACENT_TITLE_RE.test(title) && !other) return 80;
  if (other) return 25;
  return 60; // "Software Engineer", "Developer": stack unknown from the title
};

const seniorityOf = (title, levels) => {
  const s = `${title} ${levels}`;
  if (/\b(staff|principal|director|head of|vp|vice president|chief|cto|architect|distinguished)\b/i.test(s)) return { score: 20, flag: 'Staff+' };
  if (/\b(intern|internship|trainee)\b/i.test(s)) return { score: 70, flag: 'Internship' };
  if (/\b(junior|jr\.?|entry|graduate|associate)\b/i.test(s)) return { score: 100, flag: 'Junior' };
  if (/\b(senior|sr\.?|lead|tech lead|expert)\b/i.test(s)) return { score: 55, flag: 'Senior' };
  return { score: 90, flag: null };
};

const LOCATION_SCORE = { ph: 100, worldwide: 100, unknown: 65, restricted: 15 };

/**
 * Scores a normalized job against the compiled profile. Returns null when it is not a developer role or
 * hits an excluded word: those are never shown.
 */
export const scoreJob = (job, cp) => {
  const title = job.title;
  if (!DEV_TITLE_RE.test(title) || NON_DEV_TITLE_RE.test(title)) return null;
  if (cp.exclude && (cp.exclude.test(title) || cp.exclude.test(job.company))) return null;

  const head = `${title}\n${job.tags.join(', ')}`;
  const text = `${head}\n${job.description}`;
  const matched = [];
  let have = 0;
  for (const s of cp.skills) {
    if (!s.re.test(text)) continue;
    matched.push(s.name);
    // A skill in the title or tags counts for more than one buried in the description.
    have += s.weight * (s.re.test(head) ? 1.5 : 1);
  }
  const missing = cp.other.filter((t) => t.re.test(text)).map((t) => t.name);
  const skills = Math.round(Math.min(100, (100 * have * 1.15) / (have + 1.5 * missing.length + 2)));
  const titleFit = titleScore(title);
  const location = LOCATION_SCORE[job.eligibility];
  const level = seniorityOf(title, job.levels);

  let score = 0.5 * skills + 0.2 * titleFit + 0.2 * location + 0.1 * level.score;
  // Other countries only: worth seeing, but most can't hire from the Philippines.
  if (job.eligibility === 'restricted') score *= 0.6;
  // Not one CV skill mentioned: not related to the CV, so it falls under MIN_SCORE and is dropped.
  if (!matched.length) score = Math.min(score, MIN_SCORE - 1);

  const flags = [];
  if (job.eligibility === 'restricted') flags.push(`${clip(job.location.replace(/\s*only$/i, ''), 28)} only`);
  if (level.flag) flags.push(level.flag);
  // Paid AI-training / annotation gigs: real work, but not a developer job.
  if (/\b(trainer|training specialist|annotat\w*|data labell?ing)\b/i.test(title)) flags.push('AI training gig');

  return {
    score: Math.round(score),
    breakdown: { skills, title: titleFit, location, seniority: level.score },
    // Best skills first, so the list shows the strongest matches.
    matched: matched.sort((a, b) => weightOf(cp, b) - weightOf(cp, a)).slice(0, 12),
    missing: missing.slice(0, 8),
    flags,
  };
};
const weightOf = (cp, name) => cp.skills.find((s) => s.name === name)?.weight ?? 0;

/* ------------------------------------------------------------------------------------------- */
/* Sources                                                                                       */

const fetchText = async (url, accept = 'application/json') => {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
};
const fetchJson = async (url) => JSON.parse(await fetchText(url));

const job = (j) => ({
  source: j.source,
  sourceId: String(j.sourceId),
  title: oneLine(j.title, 140),
  company: oneLine(j.company, 80) || 'Unknown company',
  location: oneLine(j.location || 'Remote', 90),
  eligibility: j.eligibility ?? eligibilityOf(j.location),
  type: j.type ?? null,
  salary: j.salary ? oneLine(j.salary, 40) : null,
  url: safeUrl(j.url),
  postedAt: toMs(j.postedAt),
  tags: (j.tags ?? []).map((t) => oneLine(t, 40)).filter(Boolean).slice(0, 15),
  levels: oneLine(Array.isArray(j.levels) ? j.levels.join(' ') : j.levels ?? '', 80),
  description: clip(htmlToText(j.description), MAX_DESCRIPTION),
});

const HIMALAYAS_TERMS = ['react', 'next.js', 'frontend developer', 'full stack', 'web developer', 'typescript', 'javascript', 'node.js', 'php'];

// Asks Himalayas only for jobs open to the Philippines, so every result is one Gene can take.
const himalayas = async () => {
  const pages = await Promise.allSettled(
    HIMALAYAS_TERMS.map((q) => fetchJson(`https://himalayas.app/jobs/api/search?q=${encodeURIComponent(q)}&country=Philippines&sort=recent`)),
  );
  const ok = pages.filter((p) => p.status === 'fulfilled');
  if (!ok.length) throw pages[0].reason;
  return ok.flatMap((p) =>
    (p.value.jobs ?? []).map((j) => {
      const where = Array.isArray(j.locationRestrictions) ? j.locationRestrictions : [];
      const location = !where.length ? 'Worldwide' : where.length === 1 ? where[0] : `Philippines + ${where.length - 1} countries`;
      return job({
        source: 'Himalayas',
        sourceId: j.guid || j.applicationLink,
        title: j.title,
        company: j.companyName,
        location,
        eligibility: where.length ? 'ph' : 'worldwide',
        type: jobType(j.employmentType),
        salary: salaryText(j.minSalary, j.maxSalary, j.currency, j.salaryPeriod),
        url: j.applicationLink || j.guid,
        postedAt: j.pubDate,
        tags: j.categories?.map((c) => c.replace(/-/g, ' ')),
        levels: j.seniority,
        description: j.description || j.excerpt,
      });
    }),
  );
};

const jobicy = async () => {
  const lists = await Promise.allSettled(
    ['industry=engineering', 'tag=react', 'tag=javascript'].map((q) => fetchJson(`https://jobicy.com/api/jobs?count=50&${q}`)),
  );
  const ok = lists.filter((p) => p.status === 'fulfilled');
  if (!ok.length) throw lists[0].reason;
  return ok.flatMap((p) =>
    (p.value.jobs ?? []).map((j) =>
      job({
        source: 'Jobicy',
        sourceId: j.id,
        title: j.jobTitle,
        company: j.companyName,
        location: j.jobGeo,
        type: jobType(j.jobType),
        salary: salaryText(j.salaryMin, j.salaryMax, j.salaryCurrency, j.salaryPeriod),
        url: j.url,
        postedAt: j.pubDate,
        tags: j.jobIndustry,
        levels: j.jobLevel,
        description: j.jobDescription || j.jobExcerpt,
      }),
    ),
  );
};

const remoteok = async () => {
  const list = await fetchJson('https://remoteok.com/api?tag=dev');
  // Item 0 is RemoteOK's legal notice.
  return list
    .filter((j) => j && j.id && j.position)
    .map((j) =>
      job({
        source: 'RemoteOK',
        sourceId: j.id,
        title: j.position,
        company: j.company,
        location: j.location || 'Worldwide',
        eligibility: j.location ? undefined : 'worldwide',
        salary: salaryText(j.salary_min, j.salary_max, 'USD', 'year'),
        url: j.url || j.apply_url,
        postedAt: j.epoch || j.date,
        tags: j.tags,
        description: j.description,
      }),
    );
};

const remotive = async () => {
  const data = await fetchJson('https://remotive.com/api/remote-jobs?category=software-dev');
  return (data.jobs ?? []).map((j) =>
    job({
      source: 'Remotive',
      sourceId: j.id,
      title: j.title,
      company: j.company_name,
      location: j.candidate_required_location,
      type: jobType(j.job_type),
      salary: j.salary || null,
      url: j.url,
      postedAt: j.publication_date,
      tags: [j.category, ...(j.tags ?? [])],
      description: j.description,
    }),
  );
};

const rssTag = (item, tag) => {
  const m = item.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? m[1].replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1').trim() : '';
};

const weworkremotely = async () => {
  const feeds = await Promise.allSettled(
    ['remote-front-end-programming-jobs', 'remote-full-stack-programming-jobs', 'remote-back-end-programming-jobs'].map((c) =>
      fetchText(`https://weworkremotely.com/categories/${c}.rss`, 'application/rss+xml'),
    ),
  );
  const ok = feeds.filter((p) => p.status === 'fulfilled');
  if (!ok.length) throw feeds[0].reason;
  return ok.flatMap((p) =>
    (p.value.match(/<item>[\s\S]*?<\/item>/g) ?? []).map((item) => {
      // "Company: Job title"
      const full = decodeEntities(rssTag(item, 'title'));
      const cut = full.indexOf(': ');
      const link = rssTag(item, 'link') || rssTag(item, 'guid');
      return job({
        source: 'We Work Remotely',
        sourceId: link,
        title: cut > 0 ? full.slice(cut + 2) : full,
        company: cut > 0 ? full.slice(0, cut) : '',
        location: decodeEntities(rssTag(item, 'region')) || decodeEntities(rssTag(item, 'country')),
        type: jobType(rssTag(item, 'type')),
        url: link,
        postedAt: rssTag(item, 'pubDate'),
        tags: [rssTag(item, 'category'), ...decodeEntities(rssTag(item, 'skills')).split(',')],
        description: rssTag(item, 'description'),
      });
    }),
  );
};

const arbeitnow = async () => {
  const data = await fetchJson('https://www.arbeitnow.com/api/job-board-api');
  return (data.data ?? [])
    .filter((j) => j.remote)
    .map((j) =>
      job({
        source: 'Arbeitnow',
        sourceId: j.slug,
        title: j.title,
        company: j.company_name,
        location: j.location ? `Remote · ${j.location}` : 'Remote',
        // Arbeitnow lists European (mostly German) companies; a city here means remote within that country.
        eligibility: j.location ? (eligibilityOf(j.location) === 'unknown' ? 'restricted' : undefined) : 'unknown',
        type: jobType(j.job_types),
        url: j.url,
        postedAt: j.created_at,
        tags: j.tags,
        description: j.description,
      }),
    );
};

const greenhouse = (slugs) => async () => {
  const boards = await Promise.allSettled(
    slugs.map((slug) => fetchJson(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`).then((d) => ({ slug, d }))),
  );
  const ok = boards.filter((p) => p.status === 'fulfilled');
  if (!ok.length) throw boards[0].reason;
  return ok.flatMap(({ value: { slug, d } }) =>
    (d.jobs ?? [])
      .filter((j) => /remote|anywhere|worldwide/i.test(j.location?.name ?? ''))
      .map((j) =>
        job({
          source: 'Greenhouse',
          sourceId: `${slug}:${j.id}`,
          title: j.title,
          company: j.company_name || slug,
          location: j.location?.name,
          url: j.absolute_url,
          postedAt: j.first_published || j.updated_at,
          tags: (j.departments ?? []).map((x) => x.name),
          description: j.content,
        }),
      ),
  );
};

/* Boards with no public feed. The auto-apply extension reads their search pages in Gene's own browser and the
   Jobs tab stores what it saw in jobs/harvest; they are scored here like every other source. Both list jobs in
   the Philippines, many on-site: on-site or hybrid counts only within Metro Manila (Gene lives in Parañaque). */
const BOARD_HOSTS = { Indeed: /(^|\.)indeed\.com$/i, JobStreet: /(^|\.)jobstreet\.com$/i };
const METRO_MANILA_RE =
  /metro manila|\bncr\b|manila|makati|taguig|\bbgc\b|bonifacio|pasig|ortigas|quezon city|mandaluyong|pasay|para[nñ]aque|alabang|muntinlupa|las pi[nñ]as|san juan|marikina|caloocan|valenzuela|malabon|navotas|pateros/i;
const HOME_RE = /remote|work from home|work at home|\bwfh\b|home[\s-]?based|anywhere/i;
const boardEligibility = (where) => (HOME_RE.test(where) || METRO_MANILA_RE.test(where) ? 'ph' : /^\s*philippines\s*$/i.test(where) ? 'unknown' : 'restricted');
const UNIT_MS = { mi: 60_000, h: HOUR, d: DAY, w: 7 * DAY, mo: 30 * DAY };
/** "2h ago", "Posted 3 days ago", "Just posted", "30+ days ago" → a time before `seenAt`. */
const postedFrom = (text, seenAt, fallback) => {
  const s = String(text ?? '').toLowerCase();
  if (/^\d{4}-\d{2}-\d{2}(?:t|$)/i.test(s)) {
    const date = Date.parse(s);
    if (Number.isFinite(date)) return date;
  }
  if (/\byesterday\b/.test(s)) return seenAt - DAY;
  if (/\b(?:today|just posted|just listed)\b/.test(s)) return seenAt;
  const m = s.match(/(\d+)\s*\+?\s*(months?|mo|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w)\b/);
  if (!m) return fallback;
  const u = m[2];
  const unit = u.startsWith('mo') ? 'mo' : u.startsWith('m') ? 'mi' : u[0];
  return seenAt - Number(m[1]) * UNIT_MS[unit];
};
const hostOf = (u) => {
  try {
    return new URL(u).hostname;
  } catch {
    return '';
  }
};
const fromHarvest = (name, site) => async () => {
  if (site?.problem && !site.jobs?.length) throw new Error(String(site.problem).slice(0, 140));
  return (Array.isArray(site?.jobs) ? site.jobs : [])
    .filter((j) => j && typeof j.sourceId === 'string' && typeof j.title === 'string' && BOARD_HOSTS[name].test(hostOf(j.url)))
    .map((j) => {
      const where = oneLine(j.location, 90) || 'Philippines';
      return job({
        source: name,
        sourceId: j.sourceId,
        title: j.title,
        company: j.company,
        location: where,
        eligibility: boardEligibility(`${where} ${j.workType ?? ''}`),
        type: jobType(`${j.workType ?? ''}`),
        salary: j.salary || null,
        url: j.url,
        postedAt: postedFrom(
          j.posted,
          Number(j.postedSeenAt) || Number(j.seenAt) || Number(site.at) || Date.now(),
          Number(j.firstSeenAt) || Number(j.seenAt) || Number(site.at) || Date.now(),
        ),
        tags: [],
        description: [j.snippet, j.description].filter(Boolean).join('\n\n'),
      });
    });
};

/** Each source and how often it may be fetched. Remotive asks for at most 4 calls a day. */
const sourcesFor = (profile, harvest) => [
  { name: 'Himalayas', run: himalayas, every: 0 },
  { name: 'Jobicy', run: jobicy, every: 0 },
  { name: 'RemoteOK', run: remoteok, every: 0 },
  { name: 'Remotive', run: remotive, every: 6 * HOUR },
  { name: 'We Work Remotely', run: weworkremotely, every: 0 },
  { name: 'Arbeitnow', run: arbeitnow, every: 0 },
  ...(profile.greenhouse.length ? [{ name: 'Greenhouse', run: greenhouse(profile.greenhouse), every: 0 }] : []),
  ...Object.keys(BOARD_HOSTS)
    .filter((name) => harvest?.sites?.[name])
    .map((name) => ({ name, run: fromHarvest(name, harvest.sites[name]), every: 0, at: Number(harvest.sites[name].at) || null })),
];

/* ------------------------------------------------------------------------------------------- */
/* Collect: fetch → normalize → filter → score → dedupe → merge with what was already known     */

export const idOf = (source, sourceId) => createHash('sha1').update(`${source}\n${sourceId}`).digest('base64url').slice(0, 20);
const sameJobKey = (j) => `${norm(j.company)}|${norm(j.title)}`;

/**
 * Pure apart from the network: fetches every due source and returns the new feed plus the descriptions of
 * jobs it hasn't stored yet. `previous` is the stored feed (or null).
 */
export async function collectJobs(rawProfile, previous, now = Date.now(), harvest = null) {
  const profile = cleanProfile(rawProfile);
  const cp = compileProfile(profile);
  const prevSources = previous?.sources ?? {};
  const prevJobs = previous?.jobs ?? [];
  const prevById = new Map(prevJobs.map((j) => [j.id, j]));

  const sources = sourcesFor(profile, harvest);
  const results = await Promise.all(
    sources.map(async (s) => {
      const last = prevSources[s.name];
      if (s.every && last?.ok && last.fetchedAt && now - last.fetchedAt < s.every) {
        return { name: s.name, status: { ...last, cached: true }, jobs: [] };
      }
      const started = Date.now();
      try {
        const jobs = await s.run();
        return { name: s.name, status: { ok: true, fetchedAt: s.at ?? now, found: jobs.length, ms: Date.now() - started }, jobs };
      } catch (err) {
        const error = err?.name === 'TimeoutError' ? 'Timed out' : clip(String(err?.message || err), 140);
        return { name: s.name, status: { ok: false, fetchedAt: now, found: 0, ms: Date.now() - started, error }, jobs: [] };
      }
    }),
  );

  const fresh = new Map(); // id → job
  const descriptions = new Map(); // id → { description, tags }
  const statuses = {};
  for (const r of results) {
    let kept = 0;
    for (const j of r.jobs) {
      if (!j.url || !j.title) continue;
      const id = idOf(j.source, j.sourceId);
      const before = prevById.get(id);
      const postedAt = j.postedAt ?? before?.postedAt ?? now;
      if (now - postedAt > MAX_AGE_MS) continue;
      const fit = scoreJob(j, cp);
      if (!fit || fit.score < MIN_SCORE) continue;
      if (fresh.has(id)) continue;
      fresh.set(id, {
        id,
        source: j.source,
        title: j.title,
        company: j.company,
        location: j.location,
        eligibility: j.eligibility,
        type: j.type,
        salary: j.salary,
        url: j.url,
        postedAt: Math.min(postedAt, now),
        firstSeenAt: before?.firstSeenAt ?? now,
        lastSeenAt: now,
        ...fit,
      });
      descriptions.set(id, { description: j.description, tags: j.tags });
      kept += 1;
    }
    statuses[r.name] = { ...r.status, ...(r.status.cached ? {} : { kept }) };
  }

  // Jobs from earlier runs that this run didn't see again (or whose source was skipped) stay a few days.
  for (const j of prevJobs) {
    if (fresh.has(j.id)) continue;
    if (now - (j.lastSeenAt ?? 0) > KEEP_UNSEEN_MS || now - (j.postedAt ?? 0) > MAX_AGE_MS) continue;
    if (cp.exclude && (cp.exclude.test(j.title) || cp.exclude.test(j.company))) continue;
    fresh.set(j.id, j);
  }

  // The same job posted on several boards: keep the best-scored copy (ties: the one seen first).
  const byKey = new Map();
  for (const j of fresh.values()) {
    const key = sameJobKey(j);
    const other = byKey.get(key);
    if (!other || j.score > other.score || (j.score === other.score && j.firstSeenAt < other.firstSeenAt)) byKey.set(key, j);
  }

  let jobs = [...byKey.values()].sort((a, b) => b.postedAt - a.postedAt || b.score - a.score).slice(0, MAX_FEED);
  // Stay under Firestore's 1 MiB document limit whatever the sources return.
  while (jobs.length && Buffer.byteLength(JSON.stringify(jobs)) > FEED_BYTES_LIMIT) jobs = jobs.slice(0, Math.floor(jobs.length * 0.9));

  const inFeed = new Set(jobs.map((j) => j.id));
  const newDetails = [...descriptions].filter(([id]) => inFeed.has(id) && !prevById.has(id));
  return { profile, jobs, sources: statuses, newDetails };
}

/* ------------------------------------------------------------------------------------------- */
/* Refresh: collect, then store                                                                  */

export async function refreshJobs(trigger) {
  const store = db();
  const lockRef = store.doc('jobs/lock');
  const feedRef = store.doc('jobs/feed');
  const now = Date.now();

  const claimed = await store.runTransaction(async (tx) => {
    const [lock, feed, profile] = await Promise.all([tx.get(lockRef), tx.get(feedRef), tx.get(store.doc('jobs/profile'))]);
    if (lock.exists && now - (lock.data().startedAt || 0) < LOCK_MS) return 'running';
    const last = feed.exists ? feed.data().refreshedAt || 0 : 0;
    // A profile saved since the last refresh always gets its refresh, cooldown or not.
    const profileChanged = profile.exists && (profile.data().updatedAt || 0) > last;
    if (trigger === 'manual' && !profileChanged && now - last < MANUAL_COOLDOWN_MS) return 'recent';
    tx.set(lockRef, { startedAt: now, trigger });
    return 'ok';
  });
  if (claimed === 'running') return { ok: true, skipped: 'A refresh is already running.' };
  if (claimed === 'recent') return { ok: true, skipped: 'Refreshed less than 2 minutes ago.' };

  try {
    const [feedSnap, profileSnap, trackSnap, harvestSnap] = await Promise.all([
      feedRef.get(),
      store.doc('jobs/profile').get(),
      store.collection('jobs_track').select().get(),
      store.doc('jobs/harvest').get(),
    ]);
    const previous = feedSnap.exists ? feedSnap.data() : null;
    const harvest = harvestSnap.exists ? harvestSnap.data() : null;
    const { profile, jobs, sources, newDetails } = await collectJobs(profileSnap.exists ? profileSnap.data() : null, previous, now, harvest);

    // Descriptions for jobs seen for the first time.
    for (let i = 0; i < newDetails.length; i += 200) {
      const batch = store.batch();
      for (const [id, d] of newDetails.slice(i, i + 200)) batch.set(store.doc(`jobs_detail/${id}`), { ...d, savedAt: now });
      await batch.commit();
    }

    await feedRef.set({ refreshedAt: Date.now(), trigger, profile, sources, jobs });

    // Drop descriptions of jobs that left the feed, unless the admin is tracking them.
    const keep = new Set([...jobs.map((j) => j.id), ...trackSnap.docs.map((d) => d.id)]);
    const gone = (previous?.jobs ?? []).map((j) => j.id).filter((id) => !keep.has(id));
    for (let i = 0; i < gone.length; i += 400) {
      const batch = store.batch();
      for (const id of gone.slice(i, i + 400)) batch.delete(store.doc(`jobs_detail/${id}`));
      await batch.commit().catch(() => {});
    }

    const fresh = jobs.filter((j) => j.firstSeenAt === now).length;
    return { ok: true, total: jobs.length, fresh, failed: Object.entries(sources).filter(([, s]) => !s.ok).map(([n]) => n) };
  } finally {
    await lockRef.set({ startedAt: 0, trigger }).catch(() => {});
  }
}
