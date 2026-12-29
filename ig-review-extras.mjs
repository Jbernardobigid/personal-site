/**
 * ig-review-extras.mjs
 * The parts of the weekly review added after its first week: Reel kits posted, newsletter
 * signups by source, what was done after an alert, and what Jorge's posts have in them.
 * Pure functions, no network. Anything that could not be read is null, never zero.
 */

import { saoPauloDay, shiftDay } from './ig-account-metrics.mjs';
import { COMPARED_ELEMENTS } from './ig-real-elements.mjs';
import { MIN_SAMPLE, cleanTitle, kindOf, median } from './ig-review-stats.mjs';
import { signupStats } from './newsletter-sources.mjs';

const HOUR_MS = 3_600_000;
const FOLLOW_UP_HOURS = 48;
const D7_DAYS = 7;
/** Seven-day numbers only cover the 8 weeks a median needs from here on. */
export const EXPLORATORY_UNTIL = '2027-03-01';
/** Posts he made or filmed. Against the pipeline's this would only measure who made them. */
const HIS = ['Jorge', 'Kit', 'Collaboration'];
const KINDS = ['Reel', 'Estático'];

const known = (value) => typeof value === 'number' && Number.isFinite(value);
const dayOf = (instant) => saoPauloDay(new Date(instant));
const between = (day, first, last) => day >= first && day <= last;
const cardOf = (labels, post) => labels.get(post.mediaId) ?? labels.get(post.permalink) ?? null;

/* ── Reel kits ─────────────────────────────────────────────── */

/** @param {{ week: string, posted: boolean }[]} kits  the kit cards of the last two weeks */
export function kitStats(kits, { first }) {
  const count = (week) => {
    const made = kits.filter((k) => k.week === week);
    return { delivered: made.length, posted: made.filter((k) => k.posted).length };
  };
  return { current: count(first), previous: count(shiftDay(first, -7)) };
}

/* ── what his posts have in them ───────────────────────────── */

function compare(posts, name) {
  const reach = (isIn) => {
    const values = posts.filter((x) => x.elements.includes(name) === isIn).map((x) => x.reach).filter(known);
    return { median: median(values), n: values.length };
  };
  const withIt = reach(true);
  const without = reach(false);
  return { withIt, without, enough: withIt.n >= MIN_SAMPLE && without.n >= MIN_SAMPLE };
}

/**
 * Reach with and without each element, among his own posts only and never mixing Reel with
 * static. `unmarked` are his posts of the reviewed week whose card says nothing yet.
 */
export function presenceStats(d7, labels, ranges, now) {
  const his = d7.map((row) => ({ row, card: cardOf(labels, row), day: dayOf(row.publishedAt) }))
    .filter(({ card, day }) => card && HIS.includes(card.origin) && between(day, ranges.baseFirst, ranges.cohortLast));
  const marked = his.filter(({ card }) => card.realElements.length)
    .map(({ row, card }) => ({ kind: kindOf(row.format), elements: [...card.realElements, ...(card.origin === 'Collaboration' ? ['Collaboration'] : [])], reach: row.metrics?.reach }));
  return {
    marked: marked.length,
    comparisons: KINDS.flatMap((kind) => {
      const posts = marked.filter((x) => x.kind === kind);
      if (!posts.length) return [];
      return [...COMPARED_ELEMENTS, 'Collaboration'].map((name) => ({ name, kind, ...compare(posts, name) }))
        .filter((c) => c.withIt.n > 0 && c.without.n > 0);   // in all or in none: nothing to compare
    }),
    unmarked: his.filter(({ card, day }) => !card.realElements.length && day >= ranges.cohortFirst)
      .map(({ row, card }) => ({ title: cleanTitle(row.caption), url: card.url ?? null })),
    exploratory: saoPauloDay(now) < EXPLORATORY_UNTIL,
  };
}

/* ── alerts ────────────────────────────────────────────────── */

/** done | skipped | unknown, from the two things only he can tell. */
const said = (actions, name) => (actions.includes(name) ? 'done' : actions.includes('Skipped') ? 'skipped' : 'unknown');

function describeAlert(alert, { posts, stories, d7, labels, now }) {
  const post = posts.find((x) => x.mediaId === alert.mediaId) ?? alert;
  const from = Date.parse(alert.alertedAt);
  const until = from + FOLLOW_UP_HOURS * HOUR_MS;
  const inTime = (x) => Date.parse(x.publishedAt) > from && Date.parse(x.publishedAt) <= until;
  const actions = cardOf(labels, post)?.alertActions ?? [];
  return {
    title: cleanTitle(post.caption), permalink: alert.permalink ?? null, day: dayOf(alert.alertedAt),
    ratio: alert.ratio, median: alert.median, baselineCount: alert.baselineCount ?? null,
    open: now.getTime() < until,
    stories: stories.filter(inTime).length,
    followUps: posts.filter((x) => x.mediaId !== alert.mediaId && x.origin !== 'Pipeline' && inTime(x)).length,
    pinned: said(actions, 'Comment pinned'),
    newsletter: said(actions, 'Newsletter mentioned'),
    d7: d7.find((x) => x.mediaId === alert.mediaId)?.metrics ?? null,
  };
}

/** Alerts sent last week, and those whose post completed 7 days last week. */
export function alertStats(alerts, data, ranges) {
  const inWeek = (day) => between(day, ranges.first, ranges.last);
  const completed = ({ mediaId }) => {
    const post = data.posts.find((x) => x.mediaId === mediaId);
    return Boolean(post) && inWeek(shiftDay(dayOf(post.publishedAt), D7_DAYS));
  };
  return alerts.filter((a) => inWeek(dayOf(a.alertedAt)) || completed(a))
    .sort((a, b) => a.alertedAt.localeCompare(b.alertedAt)).map((a) => describeAlert(a, data));
}

/**
 * contacts, kits and alerts are undefined when they could not be read; so are posts, d7,
 * stories and labels, and then what depends on them is null too.
 */
export function buildExtras({ now, ranges, posts, d7, stories, labels, contacts, kits, alerts }) {
  const data = { now, posts, d7, stories, labels };
  const complete = posts && d7 && stories && labels;
  return {
    kits: kits ? kitStats(kits, ranges) : null,
    signups: contacts ? signupStats(contacts, ranges) : null,
    presence: d7 && labels ? presenceStats(d7, labels, ranges, now) : null,
    alerts: alerts && complete ? alertStats(alerts, data, ranges) : null,
  };
}
