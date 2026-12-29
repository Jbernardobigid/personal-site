/**
 * ig-collect.mjs
 * Runs every 4 hours. Saves results for every Instagram post (pipeline or manual) at
 * fixed ages, hourly-slot readings for the first 48 hours, live Stories (they vanish
 * after 24 hours) and, on the first run of each São Paulo day, account numbers, the
 * full media list and a database backup.
 *
 * Usage:  node ig-collect.mjs [--dry-run]
 * Requires: INSTAGRAM_ACCESS_TOKEN, NOTION_API_KEY, NOTION_IG_DB_ID.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { openStore, spDay } from './ig-store.mjs';
import { classifyError, fetchInsights, formatOf } from './ig-metric-sets.mjs';
import { resolveDataDir, igDataDir } from './ig-data-dir.mjs';
import { getRichText, getSelect } from './notion-api.mjs';
import { dayCompleteAt } from './ig-account-metrics.mjs';

const HOUR_MS = 3_600_000;
const HORIZONS = [['D1', 24], ['D3', 72], ['D7', 168], ['D28', 672]];
const LATE_FACTOR = 1.5;
const HOURLY_UNTIL = 48;
// A bit past 1.5 x 28 days, so a late D28 is still taken, or recorded as missed.
const LOOKBACK_HOURS = 45 * 24;
const MAX_PARALLEL = 6;
const BACKOFF_MS = [2_000, 10_000, 30_000];
const MAX_LIST_PAGES = 200;
const MEDIA_FIELDS = 'id,caption,media_type,media_product_type,permalink,timestamp';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** graphCall limited to `maxParallel` at once, retrying rate limit errors with growing delays. */
export function createGraphClient(graphCall, { sleep = wait, maxParallel = MAX_PARALLEL } = {}) {
  let free = maxParallel;
  const queue = [];
  const acquire = () => (free > 0 ? (free--, Promise.resolve()) : new Promise((r) => queue.push(r)));
  const release = () => (queue.length ? queue.shift()() : free++);
  return async (...args) => {
    await acquire();
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await graphCall(...args);
        } catch (err) {
          if (classifyError(err) !== 'rate' || attempt >= BACKOFF_MS.length) throw err;
          await sleep(BACKOFF_MS[attempt]);
        }
      }
    } finally {
      release();
    }
  };
}

/** The 4-hour reading a post of this age belongs to (H04 = first four hours), or null. */
export function hourSlot(ageHours) {
  if (ageHours >= HOURLY_UNTIL) return null;
  return `H${String((Math.floor(Math.max(ageHours, 0) / 4) + 1) * 4).padStart(2, '0')}`;
}

/** Fixed-age snapshots this post has reached and does not have yet. */
export function dueHorizons(ageHours, done) {
  return HORIZONS
    .filter(([name, hours]) => ageHours >= hours && !done.has(name))
    .map(([horizon, hours]) => ({ horizon, missed: ageHours > hours * LATE_FACTOR }));
}

/**
 * Media list, newest first. Stops after the first page that reaches `stopBefore`;
 * without it, reads everything. Any page failing throws: a partial list would look
 * like removed posts.
 */
export async function listMedia(graph, token, { stopBefore } = {}) {
  let fields = `${MEDIA_FIELDS},is_shared_to_feed`;
  const items = [];
  let after;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const params = { fields, limit: '100', access_token: token, ...(after ? { after } : {}) };
    let body;
    try {
      body = await graph('GET', '/me/media', params);
    } catch (err) {
      if (!fields.includes('is_shared_to_feed') || !err.message.includes('is_shared_to_feed')) throw err;
      fields = MEDIA_FIELDS;   // this login type has no grid flag: list without it
      continue;
    }
    const data = body.data || [];
    items.push(...data);
    after = body.paging?.cursors?.after;
    const reachedStop = stopBefore && data.some((m) => Date.parse(m.timestamp) < stopBefore);
    if (!body.paging?.next || !after || !data.length || reachedStop) return items;
  }
  throw new Error(`media list exceeded ${MAX_LIST_PAGES} pages`);
}

/** media id -> { pageId, origin } for every Notion card that carries an IG media id. */
export async function cardsByMediaId(notion) {
  if (!notion.databaseId) throw new Error('NOTION_IG_DB_ID not set');
  const pages = await notion.queryDatabase(notion.databaseId, { property: 'IG Media ID', rich_text: { is_not_empty: true } });
  return new Map(pages
    .map((page) => [getRichText(page, 'IG Media ID').trim(), { pageId: page.id, origin: getSelect(page, 'Origin') }])
    .filter(([mediaId]) => mediaId));
}

/** Card label first; a card without one is the pipeline's. Unknown while Notion is down. */
function originOf(cards, mediaId, known) {
  if (!cards) return null;
  const card = cards.get(mediaId);
  if (card) return card.origin || 'Pipeline';
  return known && known !== 'Jorge' ? null : 'Jorge';
}

/** Insights, or why there are none: a removed post or one Instagram won't report on. */
export async function readInsights(ctx, mediaId, format) {
  try {
    return await fetchInsights({ graphCall: ctx.graph, mediaId, format, token: ctx.token });
  } catch (err) {
    const kind = classifyError(err);
    if (kind === 'unavailable') return { skipped: 'noInsights' };
    if (kind !== 'gone') throw err;
    // The same wording covers missing permissions, so check the post itself is gone.
    try {
      await ctx.graph('GET', `/${mediaId}`, { fields: 'id', access_token: ctx.token });
    } catch (lookup) {
      if (classifyError(lookup) === 'gone') return { skipped: 'gone' };
      throw lookup;
    }
    throw err;
  }
}

/** Counts a reading's outcome on the run and returns its metrics, or null. */
function record(ctx, result, format) {
  if (result.skipped) {
    ctx.summary[result.skipped]++;
    return null;
  }
  for (const name of result.unsupported) ctx.unsupported.add(`${format}: ${name}`);
  return result.metrics;
}

async function collectPost(ctx, media) {
  const age = (ctx.clock().getTime() - Date.parse(media.timestamp)) / HOUR_MS;
  if (age > LOOKBACK_HOURS) return;
  const known = ctx.known.get(media.id);
  const format = formatOf(media);
  const post = {
    mediaId: media.id, permalink: media.permalink, publishedAt: media.timestamp, format,
    origin: originOf(ctx.cards, media.id, known?.origin), caption: media.caption,
    notionPageId: ctx.cards?.get(media.id)?.pageId,
  };
  ctx.write(() => ctx.store.upsertPost(post));

  const done = ctx.done.get(media.id) || new Set();
  const due = dueHorizons(age, done);
  const slot = hourSlot(age);
  const toRead = [...(slot && !done.has(slot) ? [slot] : []), ...due.filter((d) => !d.missed).map((d) => d.horizon)];
  const missed = due.filter((d) => d.missed).map((d) => d.horizon);
  const takenAt = ctx.clock().toISOString();
  const ageHours = Math.round(age * 100) / 100;
  const save = (horizon, metrics) => {
    ctx.write(() => ctx.store.saveSnapshot({ mediaId: media.id, horizon, takenAt, ageHours, metrics, backfilled: false }));
  };
  for (const horizon of missed) save(horizon, { missed: true });
  ctx.summary.missed += missed.length;

  const metrics = toRead.length ? record(ctx, await readInsights(ctx, media.id, format), format) : null;
  if (metrics) {
    for (const horizon of toRead) save(horizon, metrics);
    ctx.summary.snapshots += toRead.length;
  }
  if (toRead.length || missed.length) {
    ctx.rows.push({ mediaId: media.id, format, age: ageHours, origin: post.origin || known?.origin || '?',
      horizons: [...(metrics ? toRead : []), ...missed.map((h) => `${h} missed`)].join(', '),
      reach: metrics?.reach, views: metrics?.views });
  }
}

/** Runs one task, keeping the rest of the run going if it fails. */
async function guard(ctx, label, task) {
  try {
    return await task();
  } catch (err) {
    ctx.failures.push(`${label}: ${err.message}`);
    return undefined;
  }
}

async function collectMedia(ctx, needInventory) {
  const stopBefore = needInventory ? undefined : ctx.clock().getTime() - LOOKBACK_HOURS * HOUR_MS;
  const media = await guard(ctx, 'media list', () => listMedia(ctx.graph, ctx.token, { stopBefore }));
  if (!media) return;
  const feed = media.filter((m) => !['STORY', 'AD'].includes(m.media_product_type));
  if (needInventory) await guard(ctx, 'inventory', () => saveInventory(ctx, feed));
  await Promise.all(feed.map((m) => guard(ctx, `post ${m.id}`, () => collectPost(ctx, m))));
}

function saveInventory(ctx, media) {
  if (!media.length) throw new Error('the media list came back empty; not recording every post as removed');
  const items = media.map((m) => ({
    mediaId: m.id, sharedToFeed: m.media_product_type === 'REELS' ? m.is_shared_to_feed ?? null : true,
  }));
  ctx.write(() => { ctx.summary.inventory = ctx.store.saveInventory({ day: ctx.day, items }); });
  ctx.summary.listed = items.length;
}

async function collectStories(ctx) {
  const body = await ctx.graph('GET', '/me/stories', { fields: 'id,timestamp,media_type', limit: '100', access_token: ctx.token });
  await Promise.all((body.data || []).map((story) => guard(ctx, `story ${story.id}`, async () => {
    const metrics = record(ctx, await readInsights(ctx, story.id, 'story'), 'story');
    if (!metrics) return;
    ctx.write(() => ctx.store.saveStory({ mediaId: story.id, publishedAt: story.timestamp, takenAt: ctx.clock().toISOString(), metrics }));
    ctx.summary.stories++;
  })));
}

/**
 * Numbers for yesterday, once Instagram has closed that day (see ig-account-metrics.mjs).
 * A number that could not be read is tried again on every later run of the day.
 */
async function collectAccount(ctx, fetchAccountDay) {
  const day = spDay(Date.parse(`${ctx.day}T12:00:00-03:00`) - 24 * HOUR_MS);
  if (ctx.clock() < dayCompleteAt(day)) return;
  const saved = ctx.store.accountDays({ since: day }).find((row) => row.day === day);
  if (saved && Object.values(saved).every((v) => v !== null)) return;
  if (!fetchAccountDay) {
    ctx.log('Account numbers skipped: no fetchAccountDay supplied.');
    return;
  }
  const { errors = [], ...numbers } = (await fetchAccountDay(day)) ?? { errors: [`nothing returned for ${day}`] };
  ctx.write(() => ctx.store.saveAccountDay({ ...numbers, day }));
  ctx.summary.account = { ...numbers, day };
  ctx.failures.push(...errors.map((e) => `account numbers: ${e}`));
  if (!saved) await settleAccountDay(ctx, fetchAccountDay, spDay(Date.parse(`${day}T12:00:00-03:00`) - 48 * HOUR_MS));
}

/**
 * One collection run. Everything that works is saved even when something else fails.
 * @returns {Promise<{ ok: boolean, failures: string[], summary: object, rows: object[] }>}
 */
export async function collect({
  graphCall, store, notion, clock = () => new Date(), fetchAccountDay, token,
  sleep, dryRun = false, backupDir, log = console.log,
}) {
  const startedAt = clock();
  const day = spDay(startedAt);
  const ctx = {
    graph: createGraphClient(graphCall, { sleep }), store, clock, token, log, day,
    write: dryRun ? () => {} : (fn) => fn(),
    failures: [], rows: [], unsupported: new Set(),
    summary: { snapshots: 0, missed: 0, stories: 0, gone: 0, noInsights: 0 },
  };
  const since = new Date(startedAt.getTime() - (LOOKBACK_HOURS + 48) * HOUR_MS);
  ctx.known = new Map(store.posts({ since }).map((p) => [p.mediaId, p]));
  ctx.done = store.snapshots({ since, includeMissed: true }).reduce(
    (map, s) => map.set(s.mediaId, new Set([...(map.get(s.mediaId) || []), s.horizon])), new Map());
  ctx.cards = (await guard(ctx, 'Notion cards', () => cardsByMediaId(notion))) || null;

  await collectMedia(ctx, !store.hasInventory(day));
  await guard(ctx, 'stories', () => collectStories(ctx));
  await guard(ctx, 'account numbers', () => collectAccount(ctx, fetchAccountDay));
  for (const name of ctx.unsupported) ctx.failures.push(`unsupported metric, saved without it (${name})`);

  if (!dryRun && !fs.existsSync(path.join(backupDir, `ig-metrics-${day}.db`))) {
    await guard(ctx, 'backup', () => store.backup(backupDir));
  }
  const ok = ctx.failures.length === 0;
  ctx.write(() => store.saveRun({ job: 'ig-collect', startedAt: startedAt.toISOString(), ok, detail: { ...ctx.summary, failures: ctx.failures } }));
  return { ok, failures: ctx.failures, summary: ctx.summary, rows: ctx.rows };
}

function table(rows) {
  const columns = ['mediaId', 'format', 'age', 'origin', 'horizons', 'reach', 'views'];
  const cells = [columns, ...rows.map((r) => columns.map((c) => String(r[c] ?? '-')))];
  const widths = columns.map((_, i) => Math.max(...cells.map((row) => row[i].length)));
  return cells.map((row) => row.map((v, i) => v.padEnd(widths[i])).join('  ')).join('\n');
}

/** Meta may revise a day for up to 48 hours, so its activity is read once more, later. */
async function settleAccountDay(ctx, fetchAccountDay, day) {
  if (!ctx.store.accountDays({ since: day }).some((row) => row.day === day)) return;
  const { reach, profileVisits, follows, unfollows, bioTaps, errors = [] } = await fetchAccountDay(day);
  ctx.failures.push(...errors.map((e) => `account numbers, second reading of ${day}: ${e}`));
  ctx.write(() => ctx.store.saveAccountDay({ day, reach, profileVisits, follows, unfollows, bioTaps }));
}

async function accountReader({ graphCall, token }) {
  const { fetchAccountDay } = await import('./ig-account-metrics.mjs');
  const { subscriberCounter } = await import('./ig-insights.mjs');
  const creds = { token, igUserId: process.env.INSTAGRAM_USER_ID };
  return (day) => fetchAccountDay({ graph: graphCall, creds, day, subscribers: subscriberCounter() });
}

/** Real dependencies for whatever the caller did not pass in. */
async function withDefaults(deps, dryRun) {
  const out = { clock: () => new Date(), ...deps };
  if (!out.graphCall || !out.notion) {
    await import('./load-env.mjs');
    out.token ??= process.env.INSTAGRAM_ACCESS_TOKEN;
    if (!out.token) throw new Error('INSTAGRAM_ACCESS_TOKEN not set');
    out.graphCall ??= (await import('./post-to-instagram.mjs')).graphCall;
    out.notion ??= { databaseId: process.env.NOTION_IG_DB_ID, queryDatabase: (await import('./notion-api.mjs')).queryDatabase };
    out.fetchAccountDay ??= await accountReader(out);
  }
  if (!out.store) {
    const file = path.join(dryRun ? resolveDataDir() : igDataDir(), 'ig-metrics.db');
    // A dry run must not create the database either.
    if (!dryRun) out.store = openStore(file, { clock: out.clock });
    else out.store = fs.existsSync(file) ? openStore(file, { readOnly: true }) : openStore(':memory:');
  }
  out.backupDir ??= path.join(resolveDataDir(), 'backups');
  return out;
}

/** @returns {Promise<number>} the exit code */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const { log = console.log, error = console.error } = deps;
  const dryRun = argv.includes('--dry-run');
  try {
    const result = await collect({ ...(await withDefaults(deps, dryRun)), dryRun, log });
    if (dryRun) {
      log(`[dry-run] Nothing was written. Would save:\n${table(result.rows)}`);
      log(`[dry-run] Account: ${JSON.stringify(result.summary.account ?? null)}`);
    }
    log(`${dryRun ? '[dry-run] ' : ''}${JSON.stringify(result.summary)}`);
    if (result.ok) return 0;
    error(`Failed: ${result.failures.length} problem(s)\n  ${result.failures.join('\n  ')}`);
    return 1;
  } catch (err) {
    error(`Failed: ${err.message}`);
    return 1;
  }
}

// Entrypoint guard: importing this module (tests, backfill) must not collect anything.
const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().then((code) => { process.exitCode = code; });
}
