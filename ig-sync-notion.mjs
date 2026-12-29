/**
 * ig-sync-notion.mjs
 * Keeps the Notion "IG Pipeline" database complete, after each collector run: a card
 * for every post in the results database (also the ones made by hand), the day-7
 * numbers and Tier on the card, and a note when a post leaves Instagram.
 *
 * This writes to a live database that people edit, so: a second card for one post is
 * worse than a missing card (anything doubtful is reported, not created), only empty
 * fields are ever filled, and every write re-reads Notion just before. The exception is a
 * Reel kit (ig-kits.mjs) that was filmed and posted: its card becomes the card of the post.
 *
 * Usage:  node ig-sync-notion.mjs [--dry-run] [--limit N]
 * Requires: NOTION_API_KEY, NOTION_IG_DB_ID and the database ig-collect.mjs writes.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { resolveDataDir } from './ig-data-dir.mjs';
import { withPublishLock } from './publish-attempts.mjs';
import { prop, getRichText, getSelect, getNumber, getUrl, getTitle } from './notion-api.mjs';
import { matchKit } from './ig-kit-card.mjs';

const REQUESTS_PER_SECOND = 3;
const BACKOFF_MS = [1_000, 3_000, 8_000, 20_000];
const MAX_QUERY_PAGES = 50;
// The publisher writes the media id onto its card right after publishing. Leave it time.
const MIN_AGE_HOURS = 2;
const HOUR_MS = 3_600_000;
const HISTORY = 20;
const MIN_HISTORY = 8;
const NAME_LENGTH = 60;
const CAPTION_PREFIX = 1900;   // old cards hold a caption cut at 2000 characters
const NOTE_LIMIT = 100;        // text objects Notion accepts in one property
const REMOVED_MARK = 'Removido do Instagram';
const D7_FIELDS = { 'D7 Views': 'views', 'D7 Reach': 'reach', 'D7 Shares': 'shares', 'D7 Saves': 'saved', 'D7 Comments': 'comments', 'D7 Follows': 'follows' };

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ── Notion client ─────────────────────────────────────────── */

// No status means the answer never arrived or was not JSON (a gateway page).
export const isPassing = (err) => !err.status || err.status === 429 || err.status >= 500;

/** notionRequest, spaced to 3 a second and retried on 429 and 5xx. */
export function createNotion({ request, databaseId, sleep = wait, now = Date.now, interval = Math.ceil(1000 / REQUESTS_PER_SECOND) }) {
  let nextStart = 0;
  async function send(method, apiPath, body) {
    const pause = nextStart - now();
    if (pause > 0) await sleep(pause);
    nextStart = now() + interval;
    return request(method, apiPath, body);
  }
  async function retrying(task) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await task();
      } catch (err) {
        if (!isPassing(err) || attempt >= BACKOFF_MS.length) throw err;
        await sleep(BACKOFF_MS[attempt]);
      }
    }
  }
  async function query(filter) {
    const results = [];
    let cursor;
    for (let page = 0; page < MAX_QUERY_PAGES; page++) {
      const body = { page_size: 100, ...(filter ? { filter } : {}), ...(cursor ? { start_cursor: cursor } : {}) };
      const data = await retrying(() => send('POST', `/databases/${databaseId}/query`, body));
      results.push(...data.results);
      if (!data.has_more) return results;
      cursor = data.next_cursor;
    }
    throw new Error('Notion query returned too many pages; refusing to work from a partial list');
  }
  return {
    query,
    get: (pageId) => retrying(() => send('GET', `/pages/${pageId}`)),
    update: (pageId, properties) => retrying(() => send('PATCH', `/pages/${pageId}`, { properties })),
    /**
     * Creating is not safe to repeat: a 5xx can arrive after the page was made. So
     * `exists` is asked before every try.
     * @returns {Promise<boolean>} false when the card was already there
     */
    async create(properties, exists) {
      let sent = false;
      return retrying(async () => {
        if ((await exists()).length) return sent;
        sent = true;
        await send('POST', '/pages', { parent: { database_id: databaseId }, properties });
        return true;
      });
    },
  };
}

/* ── matching ──────────────────────────────────────────────── */

export const normalizeLink = (url) => String(url ?? '').trim()
  .replace(/[?#].*$/, '').replace(/^https?:\/\/(www\.)?/i, '').replace(/\/+$/, '');

const normalizeText = (text) => String(text ?? '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

function sameCaption(cardText, postText) {
  const card = normalizeText(cardText);
  const post = normalizeText(postText);
  return card !== '' && (card === post || (card.length >= CAPTION_PREFIX && post.startsWith(card)));
}

const mediaIdOf = (page) => getRichText(page, 'IG Media ID').trim();

function groupBy(pages, key) {
  return pages.reduce((map, page) => {
    const k = key(page);
    return k ? map.set(k, [...(map.get(k) || []), page]) : map;
  }, new Map());
}

function indexCards(pages) {
  return {
    byId: groupBy(pages, mediaIdOf),
    byLink: groupBy(pages, (p) => normalizeLink(getUrl(p, 'Link'))),
    unlinked: pages.filter((p) => !mediaIdOf(p) && !getUrl(p, 'Link') && getSelect(p, 'Type') !== 'LinkedIn'),
  };
}

/**
 * What to do about one post: { kind, page? }. Only 'create' and a matched card are ever written.
 * @param {Set<string>} claimed  kit cards already given to a post in this run
 */
function match(index, post, now, claimed) {
  const isFresh = (now.getTime() - Date.parse(post.publishedAt)) / HOUR_MS < MIN_AGE_HOURS;
  const byId = index.byId.get(post.mediaId) || [];
  if (byId.length > 1) return { kind: 'duplicates', pages: byId };
  if (byId.length) return { kind: 'byId', page: byId[0] };
  const link = normalizeLink(post.permalink);
  // A card already tied to another post is not this one, whatever its link says.
  const byLink = (link && index.byLink.get(link) || []).filter((p) => !mediaIdOf(p));
  if (byLink.length > 1) return { kind: 'duplicates', pages: byLink };
  if (byLink.length) return { kind: 'byLink', page: byLink[0] };
  const kit = matchKit(post, index.unlinked.filter((p) => !claimed.has(p.id)));
  if (kit) return isFresh ? { kind: 'tooNew' } : { kind: 'kit', page: kit };
  if (index.unlinked.some((p) => !claimed.has(p.id) && sameCaption(getRichText(p, 'Caption'), post.caption))) return { kind: 'unlinkedMatch' };
  // The collector saw a card for this post once. A person deleted or changed it.
  if (post.notionPageId) return { kind: 'cardMissing' };
  if (post.origin && post.origin !== 'Jorge') return { kind: 'pipelineNoCard' };
  return { kind: isFresh ? 'tooNew' : 'create' };
}

/* ── tiers ─────────────────────────────────────────────────── */

const formatGroup = (format) => (format === 'reel' || format === 'video' ? 'reel' : format ? 'static' : null);
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/**
 * Compared with the 20 posts published before it (same group, same origin), so the
 * answer does not change with the day the sync runs.
 * @param {{ group, origin, reach, publishedAt }} post
 */
export function tierFor(post, history) {
  if (typeof post.reach !== 'number' || !post.group || !post.origin) return null;
  const before = history
    .filter((h) => h.group === post.group && h.origin === post.origin && typeof h.reach === 'number'
      && Date.parse(h.publishedAt) < Date.parse(post.publishedAt))
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
    .slice(0, HISTORY);
  if (before.length < MIN_HISTORY) return null;
  const middle = median(before.map((h) => h.reach));
  if (!(middle > 0)) return null;
  if (post.reach >= middle * 2) return 'Top';
  return post.reach <= middle / 2 ? 'Low' : 'Typical';
}

/* ── card contents ─────────────────────────────────────────── */

const spDate = (date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(date));

export function cardName({ caption, publishedAt }) {
  const line = String(caption ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || 'Post sem legenda';
  const chars = [...line];
  const short = chars.length > NAME_LENGTH ? `${chars.slice(0, NAME_LENGTH).join('').trim()}...` : line;
  return `${short} (${spDate(publishedAt)})`;
}

const cardType = (format) => (formatGroup(format) === 'reel' ? 'Reel' : format === 'carousel' ? 'Carousel' : 'Single');

/**
 * Notes with one more line, keeping what is there as it is, links and bold included.
 * Null when there is no room for another piece of text.
 */
export function appendNote(page, line) {
  const current = page?.properties.Notes?.rich_text || [];
  if (current.length >= NOTE_LIMIT) return null;
  const kept = current.map((x) => ({ type: x.type, [x.type]: x[x.type], ...(x.annotations ? { annotations: x.annotations } : {}) }));
  return { rich_text: [...kept, { type: 'text', text: { content: `${kept.length ? '\n\n' : ''}${line}`.slice(0, 2000) } }] };
}

/** Result fields, Tier and removal note that this card (null for a new one) still lacks. */
function results(ctx, post, page) {
  const props = {};
  const metrics = ctx.d7.get(post.mediaId);
  if (metrics) {
    for (const [field, key] of Object.entries(D7_FIELDS)) {
      if (typeof metrics[key] === 'number' && (!page || getNumber(page, field) === null)) props[field] = prop.number(metrics[key]);
    }
    const tier = !(page && getSelect(page, 'Tier')) && tierFor(ctx.ranked.get(post.mediaId), ctx.history);
    if (tier) props.Tier = prop.select(tier);
  }
  const removedOn = ctx.removed.get(post.mediaId);
  if (removedOn && !(page && getRichText(page, 'Notes').includes(REMOVED_MARK))) {
    const note = appendNote(page, `${REMOVED_MARK} (percebido em ${removedOn.split('-').reverse().join('/')}).`);
    if (note) props.Notes = note;
  }
  return props;
}

function newCard(ctx, post) {
  return {
    Name: prop.title(cardName(post)),
    Status: prop.select('Published'),
    Type: prop.select(cardType(post.format)),
    Origin: prop.select('Jorge'),
    'IG Media ID': prop.richText(post.mediaId),
    'Publish Date': prop.date(spDate(post.publishedAt)),
    ...(post.permalink ? { Link: prop.url(post.permalink) } : {}),
    ...(post.caption ? { Caption: prop.longText(post.caption) } : {}),
    ...results(ctx, post, null),
  };
}

/** Only what an existing card is missing. A kit's planned date gives way to the real one. */
function missingOn(ctx, post, page, kind) {
  return {
    ...(kind === 'kit' ? { 'IG Media ID': prop.richText(post.mediaId), Status: prop.select('Published'), 'Publish Date': prop.date(spDate(post.publishedAt)) } : {}),
    ...(!getUrl(page, 'Link') && post.permalink ? { Link: prop.url(post.permalink) } : {}),
    // Matched by link alone says nothing about who made it.
    ...(kind === 'byId' && !getSelect(page, 'Origin') ? { Origin: prop.select('Pipeline') } : {}),
    ...results(ctx, post, page),
  };
}

/* ── what the store knows ──────────────────────────────────── */

/** media id -> the day it was first seen gone, from the collector's daily list comparison. */
function removedPosts(runs) {
  const gone = new Map();
  for (const run of [...runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt))) {
    if (run.job !== 'ig-collect' || !run.detail?.inventory) continue;
    for (const id of run.detail.inventory.removed || []) if (!gone.has(id)) gone.set(id, spDate(run.startedAt));
    for (const id of run.detail.inventory.added || []) gone.delete(id);
  }
  return gone;
}

function context(store, posts, index) {
  const d7 = new Map(store.snapshots({ horizon: 'D7' }).filter((s) => !s.backfilled).map((s) => [s.mediaId, s.metrics]));
  const originOf = (post) => {
    const [page] = index.byId.get(post.mediaId) || [];
    if (page) return getSelect(page, 'Origin') || 'Pipeline';
    return post.origin || (post.notionPageId ? null : 'Jorge');
  };
  const ranked = new Map(posts.map((p) => [p.mediaId,
    { group: formatGroup(p.format), origin: originOf(p), reach: d7.get(p.mediaId)?.reach ?? null, publishedAt: p.publishedAt }]));
  return { d7, ranked, history: [...ranked.values()], removed: removedPosts(store.runs()) };
}

/* ── one run ───────────────────────────────────────────────── */

const byIdOrLink = (post) => () => [
  { property: 'IG Media ID', rich_text: { equals: post.mediaId } },
  ...(post.permalink ? [{ property: 'Link', url: { equals: post.permalink } }] : []),
];

async function createCard(out, ctx, notion, post, dryRun) {
  const properties = newCard(ctx, post);
  if (!dryRun && !(await notion.create(properties, () => notion.query({ or: byIdOrLink(post)() })))) return;
  out.summary.created++;
  out.examples.push(`create "${cardName(post)}" (${properties.Type.select.name}${properties.Tier ? `, ${properties.Tier.select.name}` : ''})`);
}

async function updateCard(out, ctx, notion, post, found, dryRun) {
  let changes = missingOn(ctx, post, found.page, found.kind);
  if (!Object.keys(changes).length) return;
  if (!dryRun) {
    // Someone may have filled a field since the list was read.
    const page = await notion.get(found.page.id);
    if (page.archived || page.in_trash) return;
    if (found.kind === 'kit' && mediaIdOf(page)) return;
    changes = missingOn(ctx, post, page, found.kind);
    if (!Object.keys(changes).length) return;
    await notion.update(page.id, changes);
  }
  out.summary.updated++;
  out.examples.push(`update "${getTitle(found.page)}": ${Object.keys(changes).join(', ')}`);
}

const LEFT_ALONE = {
  unlinkedMatch: 'a card without IG Media ID has the same caption: add the id to that card by hand',
  cardMissing: 'had a card before that is gone or changed: not created again',
  pipelineNoCard: 'marked as made by the pipeline but has no card',
  tooNew: 'published under 2 h ago, left for the next run',
  noDate: 'has no publish date',
};

/**
 * @returns {Promise<{ ok: boolean, failures: string[], summary: object, examples: string[], notes: string[] }>}
 */
export async function sync({ notion, store, clock = () => new Date(), dryRun = false, limit = Infinity }) {
  const posts = store.posts();
  const index = indexCards(await notion.query());
  const ctx = context(store, posts, index);
  const out = {
    failures: [], examples: [], notes: [],
    summary: { posts: posts.length, created: 0, updated: 0, duplicates: 0, unlinkedMatch: 0, cardMissing: 0, pipelineNoCard: 0, tooNew: 0, noDate: 0 },
  };
  const claimed = new Set();
  for (const post of posts) {
    if (out.summary.created + out.summary.updated >= limit) break;
    const found = post.publishedAt ? match(index, post, clock(), claimed) : { kind: 'noDate' };
    if (found.kind === 'kit') claimed.add(found.page.id);
    try {
      if (found.kind === 'duplicates') {
        out.summary.duplicates++;
        out.failures.push(`post ${post.mediaId} has ${found.pages.length} cards (${found.pages.map((p) => `"${getTitle(p)}"`).join(', ')}): keep one`);
      } else if (found.kind === 'create') {
        await createCard(out, ctx, notion, post, dryRun);
      } else if (found.page) {
        await updateCard(out, ctx, notion, post, found, dryRun);
      } else {
        out.summary[found.kind]++;
        if (found.kind !== 'tooNew') out.notes.push(`post ${post.mediaId} (${post.permalink || 'no link'}): ${LEFT_ALONE[found.kind]}`);
      }
    } catch (err) {
      out.failures.push(`post ${post.mediaId}: ${err.message}`);
    }
  }
  return { ok: out.failures.length === 0, ...out };
}

/* ── command line ──────────────────────────────────────────── */

/** The value of a --flag that takes a whole number of 1 or more. */
export function countFlag(argv, name, fallback) {
  if (!argv.includes(name)) return fallback;
  const value = Number(argv[argv.indexOf(name) + 1]);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} needs a whole number, 1 or more`);
  return value;
}

/** Loaded late: node:sqlite is missing on old Node versions. */
export async function openResults() {
  const file = path.join(resolveDataDir(), 'ig-metrics.db');
  if (!fs.existsSync(file)) throw new Error(`results database not found at ${file}; run ig-collect.mjs or ig-backfill.mjs first`);
  const { openStore } = await import('./ig-store.mjs');
  return openStore(file, { readOnly: true });
}

/** Real Notion settings for whatever the caller did not pass in. */
export async function notionFromEnv(deps) {
  if (deps.request) return createNotion(deps);
  await import('./load-env.mjs');
  const databaseId = process.env.NOTION_IG_DB_ID;
  if (!databaseId) throw new Error('NOTION_IG_DB_ID not set');
  if (!process.env.NOTION_API_KEY) throw new Error('NOTION_API_KEY not set');
  const { notionRequest } = await import('./notion-api.mjs');
  return createNotion({ ...deps, request: notionRequest, databaseId });
}

/** Runs a writing task alone. lockFile null (tests) takes no lock. */
export async function alone(task, lockFile = path.join(resolveDataDir(), 'notion-sync.lock')) {
  if (lockFile === null) return { ran: true, result: await task() };
  return withPublishLock(task, { file: lockFile });
}

/** @returns {Promise<number>} the exit code */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const { log = console.log, error = console.error } = deps;
  const dryRun = argv.includes('--dry-run');
  try {
    const limit = countFlag(argv, '--limit', Infinity);
    const notion = await notionFromEnv(deps);
    const store = deps.store || await openResults();
    const task = () => sync({ notion, store, clock: deps.clock, dryRun, limit });
    const { ran, result } = dryRun ? { ran: true, result: await task() } : await alone(task, deps.lockFile);
    if (!ran) {
      log('Another Notion sync or labelling run is active; nothing to do.');
      return 0;
    }
    const { summary, examples, notes } = result;
    for (const note of notes) log(`Needs a look: ${note}`);
    if (dryRun) {
      log(`[dry-run] Nothing was written. Would create ${summary.created} card(s) and update ${summary.updated}.`);
      for (const line of [...examples.filter((e) => e.startsWith('create')).slice(0, 3), ...examples.filter((e) => e.startsWith('update')).slice(0, 3)]) log(`  ${line}`);
    }
    log(`${dryRun ? '[dry-run] ' : ''}${JSON.stringify(summary)}`);
    if (result.ok) return 0;
    error(`Failed: ${result.failures.length} problem(s)\n  ${result.failures.join('\n  ')}`);
    return 1;
  } catch (err) {
    error(`Failed: ${err.message}`);
    return 1;
  }
}

// Entrypoint guard: importing this module (tests, label suggester) must not sync.
const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().then((code) => { process.exitCode = code; });
}
