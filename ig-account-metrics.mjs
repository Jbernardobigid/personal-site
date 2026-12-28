/**
 * ig-account-metrics.mjs
 * Account-level Instagram numbers for a window of whole days. Shared by the weekly
 * email (ig-insights.mjs) and the collector (ig-collect.mjs), so both agree.
 *
 * Two things the API does not tell you:
 *  - `profile_views` with period=week silently returns about two days, not seven. That
 *    is why the weekly email under-reported visits until 2026-12-28. The working form
 *    is period=day + metric_type=total_value + since/until.
 *  - since/until are not a stopwatch. Instagram sums every daily bucket whose CLOSING
 *    time falls inside [since, until], and its day closes at midnight in California
 *    (04:00 or 05:00 in São Paulo). A midnight-to-midnight window can therefore cover
 *    6, 7 or 8 days. Cutting at 08:00 São Paulo is safely past the closing time all
 *    year, so 7 x 24 h always means exactly 7 buckets.
 */

const DAY_MS = 86_400_000;
const CUT_HOUR = 'T08:00:00-03:00';   // São Paulo has had no daylight saving since 2019
const seconds = (ms) => Math.floor(ms / 1000);

/** YYYY-MM-DD in São Paulo. */
export function saoPauloDay(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(date);
}

/** The day `n` days after (or before) a YYYY-MM-DD day. */
export function shiftDay(day, n) {
  return new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Monday of the week a day belongs to. */
export function mondayOf(day) {
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  return shiftDay(day, -((weekday + 6) % 7));
}

/** since/until (unix seconds) for the `days` whole days before `day`. */
export function windowBefore(day, days = 7) {
  const until = Date.parse(`${day}${CUT_HOUR}`);
  return { since: seconds(until - days * DAY_MS), until: seconds(until) };
}

const WINDOW_METRICS = [
  { key: 'reach', metric: 'reach' },
  { key: 'profileVisits', metric: 'profile_views' },
  { key: 'bioTaps', metric: 'website_clicks' },
];

async function readTotal(graph, creds, window, metric, extra = {}) {
  const res = await graph('GET', `/${creds.igUserId}/insights`, {
    metric,
    period: 'day',
    metric_type: 'total_value',
    since: String(window.since),
    until: String(window.until),
    access_token: creds.token,
    ...extra,
  });
  const total = res.data?.find((m) => m.name === metric)?.total_value;
  if (!total) throw new Error(`no value returned for ${metric}`);
  return total;
}

/** follow_type FOLLOWER = people who followed, NON_FOLLOWER = people who left. */
function parseFollows(total) {
  const breakdown = total.breakdowns?.[0];
  if (!breakdown) throw new Error('follows_and_unfollows came back without a breakdown');
  const results = breakdown.results ?? [];   // Instagram leaves the list out when both are zero
  const of = (type) => results.find((r) => r.dimension_values?.[0] === type)?.value ?? 0;
  return { follows: of('FOLLOWER'), unfollows: of('NON_FOLLOWER') };
}

const hideToken = (message, token) => (token ? String(message).split(token).join('***') : String(message));

/**
 * Reach, profile visits, link taps, follows and unfollows for a window. One metric
 * failing leaves that value null and adds to `errors`; it never becomes a zero.
 */
export async function fetchWindowMetrics({ graph, creds, window }) {
  const read = async (label, run, empty) => {
    try { return { values: await run(), error: null }; }
    catch (err) { return { values: empty, error: `${label}: ${hideToken(err.message, creds.token)}` }; }
  };
  const parts = await Promise.all([
    ...WINDOW_METRICS.map(({ key, metric }) => read(metric, async () => {
      const { value } = await readTotal(graph, creds, window, metric);
      if (typeof value !== 'number') throw new Error('value is not a number');
      return { [key]: value };
    }, { [key]: null })),
    read('follows_and_unfollows', async () => parseFollows(
      await readTotal(graph, creds, window, 'follows_and_unfollows', { breakdown: 'follow_type' })
    ), { follows: null, unfollows: null }),
  ]);
  return {
    values: Object.assign({}, ...parts.map((p) => p.values)),
    errors: parts.map((p) => p.error).filter(Boolean),
  };
}

/** Current profile numbers. Throws: without them there is nothing to report. */
export async function fetchProfile({ graph, creds }) {
  const me = await graph('GET', '/me', { fields: 'username,followers_count,media_count', access_token: creds.token });
  return { username: me.username, followers: me.followers_count, posts: me.media_count };
}

/** Instagram's numbers for a day are complete from this moment on. */
export const dayCompleteAt = (day) => new Date(windowBefore(shiftDay(day, 1), 1).until * 1000);

/**
 * One finished day, for the collector: that day's activity plus the profile as it is now.
 * Unreadable numbers are null and listed in `errors`.
 */
export async function fetchAccountDay({ graph, creds, day, subscribers }) {
  const errors = [];
  const attempt = async (label, run) => {
    try { return await run(); } catch (err) { errors.push(`${label}: ${hideToken(err.message, creds.token)}`); return null; }
  };
  const [profile, activity, newsletterActive] = await Promise.all([
    attempt('profile', () => fetchProfile({ graph, creds })),
    fetchWindowMetrics({ graph, creds, window: windowBefore(shiftDay(day, 1), 1) }),
    subscribers ? attempt('newsletter', subscribers) : null,
  ]);
  return {
    followers: profile?.followers ?? null, mediaCount: profile?.posts ?? null, ...activity.values, newsletterActive,
    errors: [...errors, ...activity.errors],
  };
}
