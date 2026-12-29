/**
 * ig-review-stats.mjs
 * The numbers behind the weekly Instagram review. Pure functions over what ig-store
 * returns: no network, no clock of their own, inputs are never changed.
 *
 * Two rules shape everything here. A 7-day number only exists a week after a post goes
 * out, so the posts being judged are those that completed 7 days during last week.
 * And an unknown number is null: it is never zero and never enters a median.
 */

import { mondayOf, saoPauloDay, shiftDay } from './ig-account-metrics.mjs';

export const MIN_SAMPLE = 5;
export const WINDOW_WEEKS = 8;
const LIFE_MIN_AGE_HOURS = 168;
const TOP_SIZE = 3;
const TITLE_LENGTH = 45;

const FORMAT_NAMES = { reel: 'Reel', video: 'Vídeo', carousel: 'Carrossel', image: 'Foto' };
/** Reel with Reel, static with static: the two reach very different numbers of people. */
export const kindOf = (format) => (format === 'reel' || format === 'video' ? 'Reel' : 'Estático');

export function weekRanges(now) {
  const week = mondayOf(saoPauloDay(now));
  const cohortLast = shiftDay(week, -8);
  return {
    week,
    first: shiftDay(week, -7),
    last: shiftDay(week, -1),
    cohortFirst: shiftDay(week, -14),
    cohortLast,
    baseFirst: shiftDay(cohortLast, -(WINDOW_WEEKS * 7 - 1)),
  };
}

const known = (value) => typeof value === 'number' && Number.isFinite(value);
const round = (value, digits = 6) => Math.round(value * 10 ** digits) / 10 ** digits;
const dayOf = (instant) => saoPauloDay(new Date(instant));
const between = (day, first, last) => day >= first && day <= last;

export function median(values) {
  const sorted = values.filter(known).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** A value against a reference, in words. Null when either one is unknown. */
export function compareWords(value, reference, of = 'da mediana') {
  if (!known(value) || !known(reference)) return null;
  const feminine = of.replace(/^da /, 'a ');
  if (reference === 0) return value === 0 ? `igual à ${of.slice(3)}` : `acima ${of}`;
  if (value === reference) return `igual à ${of.slice(3)}`;
  const ratio = value / reference;
  if (ratio >= 2.5) return `cerca de ${Math.round(ratio)} vezes ${feminine}`;
  if (ratio >= 1.8) return `o dobro ${of}`;
  if (ratio >= 1.2) return `acima ${of}`;
  if (ratio > 0.8) return `perto ${of}`;
  if (ratio > 0.55) return `abaixo ${of}`;
  if (ratio >= 0.4) return `metade ${of}`;
  return `menos da metade ${of}`;
}

/* ── one post ──────────────────────────────────────────────── */

const per100 = (part, reach) => (known(part) && known(reach) && reach > 0 ? round((part / reach) * 100) : null);
const orNull = (value) => (known(value) ? value : null);

const READERS = {
  reach: (m) => orNull(m.reach),
  sharesRate: (m) => per100(m.shares, m.reach),
  commentsRate: (m) => per100(m.comments, m.reach),
  likesRate: (m) => per100(m.likes, m.reach),
  follows: (m) => orNull(m.follows),
  profileActions: (m) => orNull(m.profile_activity),
};

// The first metric of each list is the one the post is ranked by.
const BY_OBJECTIVE = {
  Discovery: ['reach', 'sharesRate'],
  Authority: ['commentsRate', 'likesRate'],
  Conversion: ['follows', 'profileActions'],
};

export const cleanTitle = (caption) => {
  const line = String(caption ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const plain = line.replace(/https?:\/\/\S+/g, '').replace(/\s*[\u2014\u2015]\s*/g, ', ').replace(/["“”]/g, "'").trim();
  const chars = [...plain];
  if (!chars.length) return '(sem legenda)';
  return chars.length > TITLE_LENGTH ? `${chars.slice(0, TITLE_LENGTH).join('').trim()}...` : plain;
};

/** A snapshot joined with its Notion labels. */
function describe(row, labels) {
  const card = labels.get(row.mediaId) ?? labels.get(row.permalink) ?? {};
  return {
    mediaId: row.mediaId,
    permalink: row.permalink ?? null,
    day: dayOf(row.publishedAt),
    format: FORMAT_NAMES[row.format] ?? 'Foto',
    kind: kindOf(row.format),
    title: cleanTitle(row.caption),
    pillar: card.pillar || null,
    objective: BY_OBJECTIVE[card.objective] ? card.objective : null,
    origin: card.origin || row.origin || null,
    metrics: row.metrics ?? {},
  };
}

/** Median of one metric among posts of the same kind, with how many posts back it. */
function baselineFor(base, kind, key) {
  const values = base.filter((p) => p.kind === kind).map((p) => READERS[key](p.metrics)).filter(known);
  return { median: median(values), n: values.length };
}

function judge(post, base) {
  const keys = BY_OBJECTIVE[post.objective] ?? ['reach'];
  const judged = keys.map((key) => {
    const value = READERS[key](post.metrics);
    const { median: mid, n } = baselineFor(base, post.kind, key);
    return { key, value, words: n >= MIN_SAMPLE ? compareWords(value, mid) : null };
  });
  return { ...post, reach: READERS.reach(post.metrics), judged, score: scoreOf(post, keys[0], base) };
}

/** How far above its own kind's median a post landed. Null when there is no fair comparison. */
function scoreOf(post, primary, base) {
  for (const key of [primary, 'reach']) {
    const value = READERS[key](post.metrics);
    const { median: mid, n } = baselineFor(base, post.kind, key);
    if (known(value) && n >= MIN_SAMPLE && mid > 0) return value / mid;
  }
  return null;
}

function weekResults(cohort, base, posts, ranges) {
  const judged = cohort.map((p) => judge(p, base));
  const ranked = judged.filter((p) => p.score !== null).sort((a, b) => b.score - a.score);
  const comparable = ranked.length > 1;
  const top = comparable ? ranked.slice(0, Math.min(TOP_SIZE, Math.ceil(ranked.length / 2))) : [];
  const bottom = comparable ? ranked.slice(-Math.min(TOP_SIZE, Math.floor(ranked.length / 2))).reverse() : [];
  const listed = new Set([...top, ...bottom].map((p) => p.mediaId));
  const read = new Set(cohort.map((p) => p.mediaId));
  const missing = posts.filter((p) => between(dayOf(p.publishedAt), ranges.cohortFirst, ranges.cohortLast)
    && !read.has(p.mediaId)).length;
  return { count: cohort.length, missing, top, bottom, rest: judged.filter((p) => !listed.has(p.mediaId)) };
}

/* ── medians ───────────────────────────────────────────────── */

function groupBy(posts, keyOf) {
  const groups = new Map();
  for (const post of posts) {
    const key = keyOf(post);
    if (key !== null) groups.set(key, [...(groups.get(key) ?? []), post]);
  }
  return [...groups];
}

function reachGroup(members, names) {
  const values = members.map((p) => READERS.reach(p.metrics)).filter(known);
  return { ...names, median: median(values), n: values.length, enough: values.length >= MIN_SAMPLE };
}

const byName = (a, b) => a.key.localeCompare(b.key, 'pt-BR') || a.kind.localeCompare(b.kind, 'pt-BR');
const kindOrder = (kind) => (kind === 'Reel' ? 0 : 1);

function medianTables(posts) {
  const split = (keyOf) => groupBy(posts, (p) => (keyOf(p) === null ? null : `${keyOf(p)}|${p.kind}`))
    .map(([, members]) => reachGroup(members, { key: keyOf(members[0]), kind: members[0].kind }));
  return {
    byFormat: groupBy(posts, (p) => p.format).map(([key, members]) => reachGroup(members, { key, kind: members[0].kind }))
      .sort((a, b) => kindOrder(a.kind) - kindOrder(b.kind) || b.n - a.n),
    byPillar: split((p) => p.pillar ?? 'Sem rótulo').sort(byName),
    // Kit and collaboration posts are neither side of this comparison.
    byOrigin: split((p) => (p.origin === 'Jorge' || p.origin === 'Pipeline' ? p.origin : null))
      .sort((a, b) => kindOrder(a.kind) - kindOrder(b.kind) || a.key.localeCompare(b.key)),
  };
}

const daysBetween = (first, last) => Math.round((Date.parse(last) - Date.parse(first)) / 86_400_000);

/** How many whole weeks of published posts have 7-day numbers. */
function weeksOfData(rows, ranges) {
  const days = rows.map((r) => dayOf(r.publishedAt)).filter((d) => d <= ranges.cohortLast).sort();
  if (!days.length) return 0;
  return Math.min(WINDOW_WEEKS, Math.floor((daysBetween(days[0], ranges.cohortLast) + 1) / 7));
}

function lifetime(life, labels) {
  const old = life.filter((r) => r.backfilled && r.ageHours >= LIFE_MIN_AGE_HOURS).map((r) => describe(r, labels));
  return old.length ? medianTables(old) : null;
}

/* ── the rest of the week ──────────────────────────────────── */

function storyStats(stories, ranges) {
  const mine = stories.filter((s) => between(dayOf(s.publishedAt), ranges.first, ranges.last));
  const reaches = mine.map((s) => s.metrics?.reach).filter(known);
  return { count: mine.length, medianReach: median(reaches), n: reaches.length };
}

/** Null until DM counting has ever saved anything: an empty table is not "nobody wrote". */
function dmStats(senders, ranges) {
  if (!senders.length) return null;
  const earlier = new Set(senders.filter((s) => s.day < ranges.first).map((s) => s.senderHash));
  const people = [...new Set(senders.filter((s) => between(s.day, ranges.first, ranges.last)).map((s) => s.senderHash))];
  return { people: people.length, fresh: people.filter((hash) => !earlier.has(hash)).length };
}

/**
 * Published, removed and gone from the grid between the start of last week and the start
 * of this one. `since` is the day compared against, later than Monday if data starts late.
 */
function inventoryStats(days, ranges) {
  const sorted = days.filter((d) => d.day <= ranges.week).sort((a, b) => a.day.localeCompare(b.day));
  const start = sorted.filter((d) => d.day <= ranges.first).at(-1) ?? sorted[0];
  const end = sorted.at(-1);
  if (!start || !end || end.day <= start.day || end.day < ranges.first) return null;

  const before = new Map(start.items.map((i) => [i.mediaId, i.sharedToFeed]));
  const after = new Map(end.items.map((i) => [i.mediaId, i.sharedToFeed]));
  const seen = new Map(sorted.filter((d) => d.day >= start.day).flatMap((d) => d.items.map((i) => [i.mediaId, i])));
  const ids = [...seen.keys()];
  return {
    published: ids.filter((id) => !before.has(id)).length,
    removed: ids.filter((id) => !after.has(id)).length,
    leftGrid: ids.filter((id) => before.get(id) === 1 && after.get(id) === 0).length,
    showing: after.size,
    since: start.day,
  };
}

const sumKnown = (rows) => {
  const priced = rows.map((r) => r.usd).filter(known);
  return { usd: priced.length ? round(priced.reduce((a, b) => a + b, 0)) : null, unknown: rows.length - priced.length };
};

function costStats(costs, ranges, published, cap) {
  const week = costs.filter((c) => between(dayOf(c.at), ranges.first, ranges.last));
  if (!week.length) return null;
  const { usd: total, unknown } = sumKnown(week);
  const byJob = groupBy(week, (c) => c.job).map(([job, rows]) => ({ job, ...sumKnown(rows) }))
    .sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1));
  return {
    total, unknown, byJob, published, cap,
    perPiece: total !== null && published > 0 ? round(total / published) : null,
    overCap: total !== null && known(cap) && total > cap,
  };
}

/**
 * Everything the review shows.
 * `d7` and `life` are store snapshots; `labels` maps a media id or permalink to
 * { pillar, objective, origin }; `inventory` is [{ day, items: [{ mediaId, sharedToFeed }] }].
 */
export function buildReview({
  now, posts = [], d7 = [], life = [], labels = new Map(), inventory = [], stories = [], dmSenders = [], costs = [], capUsd = null,
}) {
  const ranges = weekRanges(now);
  const rows = d7.map((r) => describe(r, labels));
  const base = rows.filter((p) => between(p.day, ranges.baseFirst, ranges.cohortLast));
  const cohort = base.filter((p) => p.day >= ranges.cohortFirst);
  const d7Weeks = weeksOfData(d7, ranges);
  const stock = inventoryStats(inventory, ranges);
  // Without an inventory, the posts the collector saw published last week.
  const published = stock?.published
    ?? posts.filter((p) => between(dayOf(p.publishedAt), ranges.first, ranges.last)).length;

  return {
    ranges,
    d7Weeks,
    results: weekResults(cohort, base, posts, ranges),
    medians: medianTables(base),
    life: d7Weeks < WINDOW_WEEKS ? lifetime(life, labels) : null,
    stories: storyStats(stories, ranges),
    dms: dmStats(dmSenders, ranges),
    inventory: stock,
    cost: costStats(costs, ranges, published, capUsd),
  };
}
