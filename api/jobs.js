// POST /api/jobs { action: 'refresh' } from the admin panel's Jobs tab, with the admin's Firebase ID token.
// Fetches the latest developer jobs now instead of waiting for the daily cron. { action: 'harvest' } re-ranks right
// after the auto-apply robot stored new Indeed / JobStreet listings in jobs/harvest.
import { adminRoute } from './_lib/server.js';
import { refreshJobs } from './_lib/jobs.js';

export default function handler(req, res) {
  return adminRoute(req, res, 'jobs', { refresh: () => refreshJobs('manual'), harvest: () => refreshJobs('harvest') });
}
