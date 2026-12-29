/**
 * ig-extras.mjs
 * One date for everything added after pipeline 2.0 went live: signups by source, what is
 * real in each post, and the record of what was done after an alert. The first planned
 * post, kits and review (31 December to 4 January) run on the code they were tested with.
 *
 * IG_EXTRAS=on or off overrides the date, to preview (`IG_EXTRAS=on node ig-review.mjs
 * --dry-run`) or to switch it all off again.
 */

import { saoPauloDay } from './ig-account-metrics.mjs';

export const LIVE_FROM = '2027-01-05';

export function extrasLive(now = new Date(), env = process.env) {
  const setting = env.IG_EXTRAS || '';
  if (!['', 'on', 'off'].includes(setting)) throw new Error(`IG_EXTRAS must be on or off, got "${setting}"`);
  return setting ? setting === 'on' : saoPauloDay(now) >= LIVE_FROM;
}
