/* Tests for the per-format metric lists, the insights parser and the metric-by-metric
   fallback. No network: graphCall is a fake. */
import {
  METRIC_SETS, formatOf, parseInsights, fetchInsights, classifyError,
} from './ig-metric-sets.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const rejects = async (name, fn, re) => {
  try { await fn(); fail++; console.log(`FAIL ${name}: did not throw`); }
  catch (e) { const ok = re.test(e.message); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: threw "${e.message}"`); }
};
const graphError = (msg) => new Error(`Graph API GET /1/insights failed — OAuthException: ${msg}`);

t('feed list', METRIC_SETS.feed, ['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'follows', 'profile_visits', 'profile_activity']);
t('reel list', METRIC_SETS.reel, ['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'ig_reels_avg_watch_time', 'ig_reels_video_view_total_time', 'reels_skip_rate']);
t('story list', METRIC_SETS.story, ['views', 'reach', 'shares', 'total_interactions', 'follows', 'profile_visits', 'profile_activity', 'replies', 'navigation']);

t('reel format', formatOf({ media_type: 'VIDEO', media_product_type: 'REELS' }), 'reel');
t('carousel format', formatOf({ media_type: 'CAROUSEL_ALBUM', media_product_type: 'FEED' }), 'carousel');
t('image format', formatOf({ media_type: 'IMAGE', media_product_type: 'FEED' }), 'image');
t('feed video format', formatOf({ media_type: 'VIDEO', media_product_type: 'FEED' }), 'video');
t('story format', formatOf({ media_type: 'IMAGE', media_product_type: 'STORY' }), 'story');
t('missing fields', formatOf({}), 'image');

t('parses both response shapes', parseInsights({ data: [
  { name: 'reach', values: [{ value: 100 }] },
  { name: 'views', total_value: { value: 200 } },
  { name: 'shares', values: [{ value: 0 }] },
  { name: 'broken' },
] }), { reach: 100, views: 200, shares: 0 });
t('empty body', parseInsights({}), {});
t('null body', parseInsights(null), {});

t('gone', classifyError(graphError("Unsupported get request. Object with ID '1' does not exist, cannot be loaded due to missing permissions, or does not support this operation")), 'gone');
t('rate limit', classifyError(graphError('(#4) Application request limit reached')), 'rate');
t('user rate limit', classifyError(graphError('(#17) User request limit reached')), 'rate');
t('few viewers', classifyError(graphError('(#10) Not enough viewers for the media to show insights')), 'unavailable');
t('before conversion', classifyError(graphError('(#100) Media posted before business account conversion')), 'unavailable');
t('bad metric', classifyError(graphError('(#100) metric[7] must be one of the following values: reach')), 'metric');
t('other', classifyError(graphError('Invalid OAuth access token')), 'other');

{
  const calls = [];
  const graphCall = async (method, path, params) => {
    calls.push({ method, path, metric: params.metric });
    return { data: params.metric.split(',').map((name) => ({ name, values: [{ value: 5 }] })) };
  };
  const r = await fetchInsights({ graphCall, mediaId: '9', format: 'reel', token: 'x' });
  t('one request when all metrics work', calls.length, 1);
  t('path', calls[0].path, '/9/insights');
  t('all reel metrics returned', Object.keys(r.metrics), METRIC_SETS.reel);
  t('nothing unsupported', r.unsupported, []);
}
{
  let calls = 0;
  const graphCall = async (_m, _p, { metric }) => {
    calls++;
    if (metric.includes('reels_skip_rate')) throw graphError('(#100) The Media Insights API does not support the reels_skip_rate metric');
    return { data: [{ name: metric, values: [{ value: 1 }] }] };
  };
  const r = await fetchInsights({ graphCall, mediaId: '9', format: 'reel', token: 'x' });
  t('retries metric by metric', calls, 1 + METRIC_SETS.reel.length);
  t('keeps what works', Object.keys(r.metrics), METRIC_SETS.reel.filter((m) => m !== 'reels_skip_rate'));
  t('reports what did not', r.unsupported, ['reels_skip_rate']);
}
await rejects('every metric failing is an error, not an empty reading',
  () => fetchInsights({ graphCall: async () => { throw graphError('(#100) metric not supported'); }, mediaId: '9', format: 'image', token: 'x' }),
  /not supported/);
{
  let calls = 0;
  await rejects('a non-metric error is not retried metric by metric',
    () => fetchInsights({ graphCall: async () => { calls++; throw graphError('Invalid OAuth access token'); }, mediaId: '9', format: 'image', token: 'x' }),
    /OAuth access token/);
  t('single call', calls, 1);
}
await rejects('rate limit during the fallback propagates', () => fetchInsights({
  graphCall: async (_m, _p, { metric }) => {
    throw graphError(metric.includes(',') ? '(#100) metric bad' : '(#4) Application request limit reached');
  }, mediaId: '9', format: 'image', token: 'x' }), /request limit/);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
