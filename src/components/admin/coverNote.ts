// Shared by the Jobs tab (Copy button) and the auto-fill robot (scripts/autofill.mjs), so both write the same note.
// No imports and only erasable TypeScript, so Node can load this file directly.

export interface CoverJob {
  title: string;
  company: string;
  matched: string[];
}

const CV_FACTS =
  'Recently I built a staff attendance system with camera-verified clock-in for a multi-branch business, an online review platform for nurses, and company websites and dashboards used daily by staff and students. I also led a small IT and web team, including 6 interns.';

/** A short cover note from the CV. It only names skills the CV has and the listing mentions. */
export function coverNote(job: CoverJob) {
  const skills = job.matched.slice(0, 4);
  const list = skills.length > 1 ? `${skills.slice(0, -1).join(', ')} and ${skills[skills.length - 1]}` : (skills[0] ?? 'React and TypeScript');
  return `Hi ${job.company} team,

I'm applying for the ${job.title} role. I'm a full-stack web developer from the Philippines, and I build fast, modern websites and web apps with ${list}.

${CV_FACTS}

I'd love to bring the same care to ${job.company}. You can see my work and download my CV at https://www.genemat.site

Thank you for your time,
Gene Wagas`;
}
