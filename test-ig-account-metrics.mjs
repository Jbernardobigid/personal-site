/* Tests for the account numbers behind the weekly email. The window arithmetic is the
   part that was wrong for months, so it is checked against Instagram's own day rule. */
import { saoPauloDay, shiftDay, mondayOf, windowBefore, fetchWindowMetrics, fetchAccountDay, fetchProfile, dayCompleteAt } from './ig-account-metrics.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};

t('late evening in São Paulo is still the same day', saoPauloDay(new Date('2026-03-11T01:30:00Z')), '2026-03-10');
t('after midnight in São Paulo is the next day', saoPauloDay(new Date('2026-03-11T03:30:00Z')), '2026-03-11');
t('shift across a year end', shiftDay('2026-01-01', -1), '2025-12-31');
t('Monday stays Monday', mondayOf('2026-12-28'), '2026-12-28');
t('Sunday belongs to the week that started six days earlier', mondayOf('2027-01-03'), '2026-12-28');
t('Wednesday goes back to Monday', mondayOf('2026-12-30'), '2026-12-28');

/* Count California midnights inside the window: that is what Instagram adds up. */
const closings = ({ since, until }) => {
  let n = 0;
  for (let s = Math.ceil(since / 3600) * 3600; s <= until; s += 3600) {
    const hour = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Los_Angeles', hour: '2-digit', hourCycle: 'h23' }).format(new Date(s * 1000));
    if (hour === '00') n++;
  }
  return n;
};
for (const day of ['2026-01-05', '2026-07-06', '2026-03-09', '2026-03-16', '2026-11-02', '2026-11-09']) {
  t(`exactly 7 Instagram days before ${day}`, closings(windowBefore(day)), 7);
  t(`exactly 1 Instagram day before ${day}`, closings(windowBefore(day, 1)), 1);
}

const creds = { token: 'SECRET', igUserId: '1' };
const total = (name, value) => ({ data: [{ name, total_value: { value } }] });
const follows = { data: [{ name: 'follows_and_unfollows', total_value: { breakdowns: [{ results: [{ dimension_values: ['FOLLOWER'], value: 4 }, { dimension_values: ['NON_FOLLOWER'], value: 2 }] }] } }] };
const calls = [];
const graph = async (method, path, params) => {
  calls.push(params);
  return params.metric === 'follows_and_unfollows' ? follows : total(params.metric, { reach: 100, profile_views: 0, website_clicks: 3 }[params.metric]);
};
const window = windowBefore('2026-12-28');
t('all metrics parsed, a real zero stays zero', await fetchWindowMetrics({ graph, creds, window }),
  { values: { reach: 100, profileVisits: 0, bioTaps: 3, follows: 4, unfollows: 2 }, errors: [] });
t('every call uses day buckets with an explicit window', calls.every((c) => c.period === 'day' && c.metric_type === 'total_value' && c.since === String(window.since) && c.until === String(window.until)), true);

const partly = await fetchWindowMetrics({ creds, window, graph: async (m, p, q) => {
  if (q.metric === 'reach') throw new Error('boom SECRET');
  if (q.metric === 'profile_views') return { data: [] };
  return graph(m, p, q);
} });
t('a failed metric is null, not zero', [partly.values.reach, partly.values.profileVisits, partly.values.bioTaps], [null, null, 3]);
t('failures are reported without the token', partly.errors, ['reach: boom ***', 'profile_views: no value returned for profile_views']);
const bare = await fetchWindowMetrics({ creds, window, graph: async (m, p, q) => q.metric === 'follows_and_unfollows' ? total(q.metric, 6) : graph(m, p, q) });
t('follows without a breakdown is an error, not a guess', [bare.values.follows, bare.errors.length], [null, 1]);

const quiet = await fetchWindowMetrics({ creds, window, graph: async (m, p, q) => q.metric === 'follows_and_unfollows' ? { data: [{ name: q.metric, total_value: { breakdowns: [{ dimension_keys: ['follow_type'] }] } }] } : graph(m, p, q) });
t('nobody came or left: two zeros', [quiet.values.follows, quiet.values.unfollows, quiet.errors], [0, 0, []]);

calls.length = 0;
const dayGraph = async (m, p, q) => (p === '/me' ? { username: 'x', followers_count: 10, media_count: 5 } : graph(m, p, q));
const oneDay = await fetchAccountDay({ graph: dayGraph, creds, day: '2026-12-27', subscribers: async () => { throw new Error('down SECRET'); } });
t('a day: profile, activity, and the part that failed', oneDay, { followers: 10, mediaCount: 5, reach: 100, profileVisits: 0, bioTaps: 3, follows: 4, unfollows: 2, newsletterActive: null, errors: ['newsletter: down ***'] });
t('complete the next morning at 08:00 in São Paulo', dayCompleteAt('2026-12-27').toISOString(), '2026-12-28T11:00:00.000Z');
t('one day ends the morning after it', [calls[0].since, calls[0].until].map((s) => new Date(s * 1000).toISOString()), ['2026-12-27T11:00:00.000Z', '2026-12-28T11:00:00.000Z']);
t('profile', await fetchProfile({ creds, graph: async () => ({ username: 'x', followers_count: 10, media_count: 5 }) }), { username: 'x', followers: 10, posts: 5 });

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
