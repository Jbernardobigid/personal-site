/**
 * ig-metric-sets.mjs
 * Which insight metrics each Instagram format accepts, and how to read them. One
 * unsupported metric makes Meta reject the whole request, so each format has its own
 * list, and a rejected list is retried metric by metric to keep what still works.
 */

const COMMON = ['views', 'reach'];

export const METRIC_SETS = Object.freeze({
  feed: Object.freeze([...COMMON, 'likes', 'comments', 'shares', 'saved', 'total_interactions',
    'follows', 'profile_visits', 'profile_activity']),
  // Reels reject follows and every profile metric.
  reel: Object.freeze([...COMMON, 'likes', 'comments', 'shares', 'saved', 'total_interactions',
    'ig_reels_avg_watch_time', 'ig_reels_video_view_total_time', 'reels_skip_rate']),
  story: Object.freeze([...COMMON, 'shares', 'total_interactions', 'follows', 'profile_visits',
    'profile_activity', 'replies', 'navigation']),
});

/** 'reel' | 'story' | 'carousel' | 'video' | 'image', from a Graph media object. */
export function formatOf(media) {
  if (media.media_product_type === 'REELS') return 'reel';
  if (media.media_product_type === 'STORY') return 'story';
  if (media.media_type === 'CAROUSEL_ALBUM') return 'carousel';
  return media.media_type === 'VIDEO' ? 'video' : 'image';
}

const metricsFor = (format) => METRIC_SETS[format === 'reel' || format === 'story' ? format : 'feed'];

/** { name: value } from an insights response, whichever of the two shapes each metric uses. */
export function parseInsights(body) {
  return Object.fromEntries((body?.data || [])
    .map((m) => [m.name, m.values?.[0]?.value ?? m.total_value?.value])
    .filter(([, value]) => value !== undefined));
}

/**
 * What a Graph API error means. graphCall only passes on the message, so this reads it.
 * @returns {'rate'|'gone'|'unavailable'|'metric'|'other'}
 */
export function classifyError(err) {
  const message = String(err?.message || '');
  if (/request limit|rate limit|too many calls|\(#(4|17|32|613)\)/i.test(message)) return 'rate';
  if (/does not exist/i.test(message) && !/nonexisting field/i.test(message)) return 'gone';
  // Nothing to read and nothing to fix: tiny Stories, and posts older than the business account.
  if (/not enough viewers|before (the )?(most recent )?(business|account).*conver/i.test(message)) return 'unavailable';
  if (/\(#100\)|metric/i.test(message)) return 'metric';
  return 'other';
}

/**
 * Insights for one media item.
 * @returns {Promise<{ metrics: object, unsupported: string[] }>}
 */
export async function fetchInsights({ graphCall, mediaId, format, token }) {
  const wanted = metricsFor(format);
  const request = async (names) => parseInsights(await graphCall('GET', `/${mediaId}/insights`, {
    metric: names.join(','), access_token: token,
  }));
  let original;
  try {
    return { metrics: await request(wanted), unsupported: [] };
  } catch (err) {
    if (classifyError(err) !== 'metric') throw err;
    original = err;
  }
  const results = await Promise.all(wanted.map(async (name) => {
    try {
      return { name, values: await request([name]) };
    } catch (err) {
      if (classifyError(err) !== 'metric') throw err;
      return { name, values: null };
    }
  }));
  if (results.every((r) => !r.values)) throw original;
  return {
    metrics: Object.assign({}, ...results.map((r) => r.values)),
    unsupported: results.filter((r) => !r.values).map((r) => r.name),
  };
}
