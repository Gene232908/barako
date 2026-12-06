// GET /api/jobs-cron: called by Vercel Cron daily at 22:00 UTC (6 AM Philippine time), see vercel.json.
import { cronRoute } from './_lib/server.js';
import { refreshJobs } from './_lib/jobs.js';

export default function handler(req, res) {
  return cronRoute(req, res, 'jobs-cron', () => refreshJobs('cron'));
}
