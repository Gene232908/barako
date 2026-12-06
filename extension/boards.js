// Readers for job boards with no public feed (Indeed PH, JobStreet PH). The extension opens their search pages
// in Gene's own browser and reads the job cards, then each new job's description, the way he would scroll
// through them. Injected with chrome.scripting.executeScript, so each function must be self-contained.

/** The job cards on a search results page. */
export function readCards(board) {
  const t = (el) => (el ? (el.innerText || el.textContent || '').replace(/[​-‍⁠﻿]/g, '').replace(/\s+/g, ' ').trim() : '');
  const out = [];
  if (board === 'JobStreet') {
    for (const card of document.querySelectorAll('article[data-job-id]')) {
      const id = card.getAttribute('data-job-id') || '';
      if (!/^\d{4,12}$/.test(id)) continue;
      const q = (name) => t(card.querySelector(`[data-automation="${name}"]`));
      out.push({
        sourceId: id,
        title: q('jobTitle') || card.getAttribute('aria-label') || '',
        company: q('jobCompany'),
        location: q('jobLocation') || q('jobCardLocation'),
        posted: card.querySelector('time[datetime]')?.getAttribute('datetime') || q('jobListingDate'),
        salary: q('jobSalary'),
        workType: '',
        snippet: q('jobShortDescription'),
        url: `https://ph.jobstreet.com/job/${id}`,
      });
    }
  } else if (board === 'Indeed') {
    const seen = new Set();
    for (const link of document.querySelectorAll('a[data-jk], a[id^="job_"], h2 a[href*="jk="], a[href*="/viewjob?jk="]')) {
      const href = new URL(link.href, location.href);
      const jk = link.getAttribute('data-jk') || link.id.match(/^job_(.+)$/)?.[1] || href.searchParams.get('jk') || '';
      if (!/^[a-z0-9]{8,24}$/i.test(jk)) continue;
      const card = link.closest('.job_seen_beacon, .jobsearch-SerpJobCard, [data-testid="job-card"]') || link.closest('li, article');
      if (!card || seen.has(jk)) continue;
      const title = link.querySelector('span[title]')?.getAttribute('title') || t(link.querySelector('span[title], span')) || t(link);
      if (!title) continue;
      seen.add(jk);
      const attrs = [...card.querySelectorAll('[data-testid="attribute_snippet_testid"]')].map(t).filter(Boolean);
      const salary = attrs.find((a) => /₱|php|\d[\d,]*\s*(-|–|to)?.*(month|year|hour|day)/i.test(a)) || '';
      out.push({
        sourceId: jk,
        title,
        company: t(card.querySelector('[data-testid="company-name"], [data-testid="companyName"], .companyName')),
        location: t(card.querySelector('[data-testid="text-location"], [data-testid="companyLocation"], .companyLocation')),
        posted: card.querySelector('time[datetime]')?.getAttribute('datetime') || t(card.querySelector('[data-testid="myJobsStateDate"], [data-testid="job-age"], .date')),
        salary,
        workType: attrs.filter((a) => a !== salary).join(' · '),
        snippet: t(card.querySelector('[data-testid="belowJobSnippet"], .job-snippet')),
        url: `https://ph.indeed.com/viewjob?jk=${jk}`,
      });
    }
  }
  return out.slice(0, 60);
}

/** The open job's description (JobStreet: its own page; Indeed: the search page's side panel). Waits up to 10s. */
export async function readDetail(board, id) {
  const text = (el) => (el ? (el.innerText || el.textContent || '').replace(/[​-‍⁠﻿]/g, '').replace(/\n{3,}/g, '\n\n').trim() : '');
  const one = (el) => text(el).replace(/\s+/g, ' ');
  for (let i = 0; i < 20; i++) {
    if (board === 'JobStreet') {
      const body = document.querySelector('[data-automation="jobAdDetails"]');
      if (body && location.pathname.includes(id)) {
        const where = one(document.querySelector('[data-automation="job-detail-location"]'));
        const workType = one(document.querySelector('[data-automation="job-detail-work-type"]'));
        return { description: text(body).slice(0, 2500), ...(where ? { location: where } : {}), ...(workType ? { workType } : {}) };
      }
    } else if (board === 'Indeed') {
      const body = document.querySelector('#jobDescriptionText');
      if (body && new URL(location.href).searchParams.get('jk') === id) return { description: text(body).slice(0, 2500) };
    }
    await new Promise((ok) => setTimeout(ok, 500));
  }
  return null;
}
