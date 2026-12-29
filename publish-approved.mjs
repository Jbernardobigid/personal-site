/**
 * publish-approved.mjs
 * Polls the Notion IG Pipeline for cards with Status = "Approved For Publishing" and
 * publishes them to Instagram, one per run, oldest first, never within
 * IG_MIN_GAP_HOURS of the newest post on the profile. Carousels and singles come from
 * social/, Reels straight from the card's Media URL (Vercel Blob). The caption comes
 * from the card, so what Jorge approved in Notion is what goes live.
 *
 * Why it is built this way: a missed post is recoverable, a duplicate is not. The card
 * is moved to "Produced" before anything irreversible, only returns to the queue if a
 * person puts it there, and a publish with no clear answer is checked against the
 * profile instead of being tried again. n8n runs this every 15 minutes.
 *
 * Usage:  node publish-approved.mjs [--dry-run]
 */

import './load-env.mjs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { queryDatabase, updatePage, notionRequest, prop, getTitle, getSelect, getRichText, getUrl } from './notion-api.mjs';
import {
  requireEnv, instagramClient, waitForContainer, isDefiniteRejection, isTemporary, readCaption, MAX_CAROUSEL_SLIDES,
} from './post-to-instagram.mjs';
import { createAttemptStore, withPublishLock } from './publish-attempts.mjs';
import { checksMode, createChecks } from './publish-checks.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// prop.richText() cuts at this length. Cards queued before captions moved to
// prop.longText() hold at most this much of a longer caption.
const NOTION_TEXT_LIMIT = 2000;

export const MIN_GAP_HOURS = 3;
const HOUR_MS = 3_600_000;
const CONTAINER_LIFETIME_MS = 24 * HOUR_MS;
// While a run is working on a card, others leave it alone this long. It outlasts the
// 5 minute processing wait; a run that dies is picked up once it lapses.
const HOLD_MS = 10 * 60_000;
const CLOCK_SKEW_MS = 2 * 60_000;
const WRITE_RETRY_MS = [2_000, 5_000, 10_000];
const LOOKUP_TRIES = 3;
const LOOKUP_WAIT_MS = 10_000;
const LOOKUP_POSTS = 5;
// Runs a card may fail for a passing reason (network, rate limit) before Jorge hears of it.
const MAX_TEMPORARY_FAILURES = 4;

/**
 * The caption to publish for a carousel or single image.
 *
 * The card wins: carousels used to be published from the staged caption.txt, so an edit
 * made in Notion during review never reached Instagram. The file is used only when the
 * card is empty, or when the card is a legacy copy that Notion truncated (it equals the
 * first 2000 characters of a longer file caption), where publishing the card would drop
 * the end of the post.
 * @param {string|undefined} cardCaption Caption property of the approved card
 * @param {string} fileCaption caption.txt from the staged folder, '' if absent
 * @returns {string}
 */
export function chooseCaption(cardCaption, fileCaption) {
  const card = (cardCaption || '').trim();
  const file = (fileCaption || '').trim();
  const isLegacyTruncation = file.length > NOTION_TEXT_LIMIT
    && card === file.slice(0, NOTION_TEXT_LIMIT).trim();
  const caption = card && !isLegacyTruncation ? card : file;
  if (!caption) throw new Error('no caption on the card or in the staged caption.txt');
  return caption;
}

/** A staged folder name under social/: letters, digits, dot, dash, underscore. */
export function isSafeCardId(id) {
  return typeof id === 'string' && /^[\w.-]+$/.test(id) && !id.includes('..');
}

/**
 * Default for the quality checks, which run before a card is locked. main() passes the
 * real ones (publish-checks.mjs). { ok: false, reasons: [...] } means "Needs Edit".
 * @param {{ pageId: string, name: string, type: string, caption: string, page: object }} card
 * @returns {Promise<{ ok: boolean, reasons?: string[] }>}
 */
export async function runPrePublishChecks(card) {
  return { ok: true };
}

/** YYYY-MM-DD in São Paulo. UTC is already tomorrow from 21:00 there. */
export function saoPauloDate(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(date);
}

export function minGapHours(env = process.env) {
  const raw = env.IG_MIN_GAP_HOURS;
  if (raw === undefined || raw === '') return MIN_GAP_HOURS;
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours < 0) throw new Error(`IG_MIN_GAP_HOURS must be a number of hours, got "${raw}"`);
  return hours;
}

/* ── Notion writes ─────────────────────────────────────────── */

const fail = (ctx, message) => {
  ctx.failures.push(message);
  ctx.log.error(`Failed: ${message}`);
};

const nowIso = (ctx) => ctx.clock.now().toISOString();
const heldUntil = (ctx) => new Date(ctx.clock.now().getTime() + HOLD_MS).toISOString();
const setStatus = (ctx, page, status) => ctx.notion.update(page.id, { Status: prop.select(status) });

async function writeWithRetry(ctx, pageId, props) {
  for (const wait of WRITE_RETRY_MS) {
    try {
      return await ctx.notion.update(pageId, props);
    } catch (e) {
      ctx.log.info(`Notion write failed (${e.message}), retrying...`);
      await ctx.clock.sleep(wait);
    }
  }
  return ctx.notion.update(pageId, props);
}

/** Existing Notes plus one more line. Jorge reads these, so no em dashes. */
const withNote = (page, note) => prop.longText(
  [getRichText(page, 'Notes'), note.replace(/\s*\u2014\s*/g, ', ')].filter(Boolean).join('\n\n'),
);

/** For a card Instagram provably never published. */
async function needsEdit(ctx, page, reason) {
  const name = getTitle(page);
  try {
    await writeWithRetry(ctx, page.id, {
      Status: prop.select('Needs Edit'),
      Notes: withNote(page, `Publicação falhou (${nowIso(ctx)}): ${reason}`),
    });
  } catch (e) {
    fail(ctx, `"${name}" not published (${reason}) and Notion could not be updated: ${e.message}`);
    return false;
  }
  fail(ctx, `"${name}" not published, moved to "Needs Edit": ${reason}`);
  return true;
}

/** Puts a card back in the queue when this run gave up before asking Instagram to publish. */
async function release(ctx, page) {
  try {
    await setStatus(ctx, page, 'Approved For Publishing');
  } catch (e) {
    fail(ctx, `could not re-approve "${getTitle(page)}", it stays in "Produced": ${e.message}`);
  }
}

const triesOf = (ctx, page) => ctx.attempts.list().find((r) => r.cardId === page.id)?.tries ?? 0;

/**
 * Nothing was published and the cause looks passing: leave the card approved so the next
 * run tries again. After MAX_TEMPORARY_FAILURES it goes to "Needs Edit", so one card
 * can neither block the queue for good nor fail unnoticed.
 */
async function retryLater(ctx, page, error, { locked }) {
  const tries = triesOf(ctx, page) + 1;
  if (tries >= MAX_TEMPORARY_FAILURES) {
    if (await needsEdit(ctx, page, `${error.message} (${tries} tentativas)`)) ctx.attempts.remove(page.id);
    return;
  }
  if (locked) await release(ctx, page);
  ctx.attempts.save({ cardId: page.id, phase: 'retry', tries, createdAt: nowIso(ctx), heldUntil: null });
  ctx.log.info(`"${getTitle(page)}" not published yet, try ${tries} of ${MAX_TEMPORARY_FAILURES}: ${error.message}`);
}

/* ── after publishing ──────────────────────────────────────── */

/** Marks a live post in Notion. The record stays until this works, so a later run can finish it. */
async function closeCard(ctx, page, { mediaId, publishedAt }) {
  const origin = page.properties.Origin;
  const props = {
    Status: prop.select('Published'),
    'IG Media ID': prop.richText(mediaId),
    'Publish Date': prop.date(saoPauloDate(new Date(publishedAt))),
    // Only where the database has the property, and never over a label already chosen.
    ...(origin && !origin.select ? { Origin: prop.select('Pipeline') } : {}),
  };
  try {
    await writeWithRetry(ctx, page.id, props);
  } catch (e) {
    fail(ctx, `published media ${mediaId} but could not update the Notion card "${getTitle(page)}" (it stays in "Produced"): ${e.message}`);
    return;
  }
  ctx.attempts.remove(page.id);
  ctx.log.info(`${getTitle(page)} → Published (media ${mediaId})`);
}

async function finish(ctx, page, record, mediaId, publishedAt) {
  const done = { ...record, phase: 'published', mediaId, publishedAt, heldUntil: null };
  ctx.log.info(`Published "${getTitle(page)}". IG media id: ${mediaId}`);
  try {
    ctx.attempts.save(done);
  } catch (e) {
    ctx.log.error(`Could not record the publish (media ${mediaId}): ${e.message}`);
  }
  await closeCard(ctx, page, done);
}

const sameText = (a, b) => {
  const clean = (s) => (s || '').replace(/\r\n/g, '\n').trim();
  return clean(a) !== '' && clean(a) === clean(b);
};

/** The post this attempt created, if the profile shows one. */
async function findPost(ctx, record) {
  const since = Date.parse(record.startedAt || record.createdAt) - CLOCK_SKEW_MS;
  for (let attempt = 1; attempt <= LOOKUP_TRIES; attempt++) {
    try {
      const posts = await ctx.graph.newestMedia(LOOKUP_POSTS);
      const match = posts.find((m) => Date.parse(m.timestamp) >= since && sameText(m.caption, record.caption));
      if (match) return match;
    } catch (e) {
      ctx.log.info(`Could not read the profile: ${e.message}`);
    }
    if (attempt < LOOKUP_TRIES) await ctx.clock.sleep(LOOKUP_WAIT_MS);
  }
  return null;
}

/** media_publish gave no clear answer: the post may be live. Look, and never send it again. */
async function recover(ctx, page, record, cause) {
  const match = await findPost(ctx, record);
  if (match) return finish(ctx, page, record, match.id, new Date(Date.parse(match.timestamp)).toISOString());

  const note = `O Instagram não confirmou a publicação (${nowIso(ctx)}) e o post PODE estar no ar. `
    + 'Confira o perfil: se o post estiver lá, mude o Status para "Published"; '
    + `se não estiver, volte para "Approved For Publishing". Detalhe: ${cause}`;
  try {
    await writeWithRetry(ctx, page.id, { Notes: withNote(page, note) });
  } catch (e) {
    ctx.log.error(`Could not write the note on "${getTitle(page)}": ${e.message}`);
  }
  ctx.attempts.remove(page.id);
  return fail(ctx, `"${getTitle(page)}" may or may not be live (${cause}). Left in "Produced": check the profile.`);
}

/* ── publishing ────────────────────────────────────────────── */

async function sendPublish(ctx, page, record) {
  const sending = { ...record, phase: 'publishing', startedAt: nowIso(ctx), heldUntil: heldUntil(ctx) };
  try {
    ctx.attempts.save(sending);
  } catch (e) {
    await release(ctx, page);
    // Otherwise the earlier record holds the queue until its hold lapses.
    try {
      ctx.attempts.remove(page.id);
    } catch (removeError) {
      ctx.log.error(`Could not clear the attempt for "${getTitle(page)}": ${removeError.message}`);
    }
    throw e;
  }
  let mediaId;
  try {
    mediaId = await ctx.graph.publish(record.containerId);
  } catch (e) {
    if (!isDefiniteRejection(e)) return recover(ctx, page, sending, e.message);
    if (await needsEdit(ctx, page, e.message)) ctx.attempts.remove(page.id);
    return undefined;
  }
  return finish(ctx, page, sending, mediaId, nowIso(ctx));
}

const EXPIRED_REASON = 'O Instagram não terminou de processar a mídia em 24 horas. Aprove de novo para tentar outra vez.';

/** Acts on what Instagram says about a container. */
async function advance(ctx, page, record, { state, detail }) {
  if (state === 'FINISHED') return sendPublish(ctx, page, record);
  if (state === 'PUBLISHED') return recover(ctx, page, record, 'container already published');
  if (state === 'ERROR' || state === 'EXPIRED') {
    const reason = state === 'ERROR' ? `Instagram could not process the media: ${detail || 'no detail'}` : EXPIRED_REASON;
    if (await needsEdit(ctx, page, reason)) ctx.attempts.remove(page.id);
    return undefined;
  }
  ctx.attempts.save({ ...record, heldUntil: null });
  ctx.log.info(`"${getTitle(page)}" is still processing; a later run resumes container ${record.containerId}.`);
  return undefined;
}

/** Everything needed to create the container. Throws when the card cannot be published. */
async function prepare(ctx, page) {
  const name = getTitle(page);
  if (getSelect(page, 'Type') === 'Reel') {
    const videoUrl = getUrl(page, 'Media URL');
    if (!videoUrl) throw new Error('Este Reel ainda não tem vídeo. Poste pelo celular, ou coloque o link do vídeo em Media URL e aprove de novo.');
    await ctx.graph.assertReachable(videoUrl);
    return { kind: 'REELS', videoUrl, caption: getRichText(page, 'Caption') };
  }
  // The name is a Notion card title and becomes a directory name, so it must be a plain
  // folder name: no separators, no "..".
  if (!isSafeCardId(name)) throw new Error(`card title "${name}" is not a valid staged folder name`);
  const urls = ctx.files.slides(name);
  if (!urls) throw new Error(`social/${name} not found on disk. Was it staged on this machine?`);
  if (!urls.length || urls.length > MAX_CAROUSEL_SLIDES) {
    throw new Error(`social/${name} has ${urls.length} slides; Instagram takes 1 to ${MAX_CAROUSEL_SLIDES}`);
  }
  const caption = chooseCaption(getRichText(page, 'Caption'), ctx.files.captionFile(name));
  for (const url of urls) await ctx.graph.assertReachable(url);
  return { kind: urls.length === 1 ? 'IMAGE' : 'CAROUSEL', urls, caption };
}

/** Container spec for a card, after the media and quality checks pass. Throws otherwise. */
async function vet(ctx, page) {
  const spec = await prepare(ctx, page);
  const verdict = await ctx.checks({
    pageId: page.id, name: getTitle(page), type: getSelect(page, 'Type') || 'Carousel', caption: spec.caption, page,
  });
  if (!verdict?.ok) throw new Error((verdict?.reasons || []).join('; ') || 'pre-publish checks failed');
  return spec;
}

async function publishNew(ctx, page) {
  const name = getTitle(page);
  let spec;
  try {
    spec = await vet(ctx, page);
  } catch (e) {
    if (ctx.dryRun) return ctx.log.info(`[dry-run] "${name}" is next but cannot go out now: ${e.message}`);
    return isTemporary(e) ? retryLater(ctx, page, e, { locked: false }) : needsEdit(ctx, page, e.message);
  }
  if (ctx.dryRun) {
    return ctx.log.info(`[dry-run] Would publish "${name}" (${spec.kind}, ${spec.urls?.length || 1} file(s), caption ${spec.caption.length} chars): oldest approved card.`);
  }

  ctx.log.info(`Publishing approved card: ${name} (${spec.kind})`);
  // Written first, so a run that dies from here on leaves a trace the next one finds.
  const creating = { cardId: page.id, phase: 'creating', tries: triesOf(ctx, page), createdAt: nowIso(ctx), heldUntil: heldUntil(ctx) };
  ctx.attempts.save(creating);
  // The lock. From here the card never reads Approved again unless nothing was sent.
  try {
    await setStatus(ctx, page, 'Produced');
  } catch (e) {
    // The write may have landed all the same: keep the trace, let the next run sort it out.
    ctx.attempts.save({ ...creating, heldUntil: null });
    throw e;
  }
  let containerId;
  try {
    containerId = await ctx.graph.createContainer(spec);
  } catch (e) {
    if (isTemporary(e)) return retryLater(ctx, page, e, { locked: true });
    if (await needsEdit(ctx, page, e.message)) ctx.attempts.remove(page.id);
    else ctx.attempts.save({ ...creating, heldUntil: null });   // still "Produced": the next run picks it up
    return undefined;
  }
  const record = {
    cardId: page.id, containerId, kind: spec.kind, caption: spec.caption,
    createdAt: nowIso(ctx), phase: 'processing', heldUntil: heldUntil(ctx),
  };
  try {
    ctx.attempts.save(record);
  } catch (e) {
    await release(ctx, page);
    throw e;
  }
  const result = await waitForContainer(containerId, ctx.graph.containerStatus, {
    now: () => ctx.clock.now().getTime(),
    sleep: ctx.clock.sleep,
    onPollError: (e) => ctx.log.info(`  status check failed: ${e.message}`),
  });
  return advance(ctx, page, record, result);
}

/* ── one run ───────────────────────────────────────────────── */

/**
 * Deals with what earlier runs left behind.
 * @returns {Promise<{ waiting: object[], done: boolean }>} waiting: containers still
 *   processing. done: this run already acted on a card and should stop.
 */
async function settle(ctx, records) {
  const waiting = [];
  for (const record of records) {
    const page = await ctx.notion.get(record.cardId);
    // Someone moved or deleted the card: that decision wins over the record.
    const expected = record.phase === 'retry' ? 'Approved For Publishing' : 'Produced';
    if (!page || getSelect(page, 'Status') !== expected) {
      if (!ctx.dryRun) ctx.attempts.remove(record.cardId);
      continue;
    }
    if (record.phase === 'retry') continue;   // still in the queue; publishNew reads the count
    const expired = ctx.clock.now().getTime() - Date.parse(record.createdAt) >= CONTAINER_LIFETIME_MS;
    if (record.phase === 'processing' && !expired) {
      waiting.push({ page, record });
      continue;
    }
    if (ctx.dryRun) {
      ctx.log.info(`[dry-run] Would first settle "${getTitle(page)}" (${expired ? 'expired' : record.phase}).`);
      continue;
    }
    if (record.phase === 'creating') await retryLater(ctx, page, new Error('the run stopped before anything was published'), { locked: true });
    else if (record.phase === 'published') await closeCard(ctx, page, record);
    else if (record.phase === 'publishing') await recover(ctx, page, record, 'the run stopped while publishing');
    else if (await needsEdit(ctx, page, EXPIRED_REASON)) ctx.attempts.remove(record.cardId);
    return { waiting, done: true };
  }
  return { waiting, done: false };
}

/** @returns {Promise<boolean>} true when this run is used up on the card */
async function resume(ctx, { page, record }) {
  if (ctx.dryRun) {
    ctx.log.info(`[dry-run] "${getTitle(page)}" is waiting on container ${record.containerId}; it goes first if Instagram has finished.`);
    return false;
  }
  let status;
  try {
    status = await ctx.graph.containerStatus(record.containerId);
  } catch (e) {
    fail(ctx, `could not check the container of "${getTitle(page)}": ${e.message}`);
    return false;
  }
  if (!['FINISHED', 'ERROR', 'EXPIRED', 'PUBLISHED'].includes(status.status_code)) {
    ctx.log.info(`"${getTitle(page)}" is still processing (${status.status_code}).`);
    return false;
  }
  await advance(ctx, page, record, { state: status.status_code, detail: status.status });
  return true;
}

/** Approved Instagram cards, oldest first. LinkedIn cards belong to publish-linkedin.mjs. */
async function approvedCards(ctx) {
  const cards = await ctx.notion.query();
  return cards
    .filter((c) => getSelect(c, 'Type') !== 'LinkedIn')
    .sort((a, b) => Date.parse(a.created_time) - Date.parse(b.created_time));
}

/** Milliseconds still to wait after the newest post on the profile. Throws if unknown. */
async function gapRemaining(ctx) {
  const [newest] = await ctx.graph.newestMedia(1);
  if (!newest) return 0;
  const posted = Date.parse(newest.timestamp);
  if (Number.isNaN(posted)) throw new Error(`cannot read the newest post's time ("${newest.timestamp}"), not publishing`);
  return Math.max(0, posted + ctx.gapHours * HOUR_MS - ctx.clock.now().getTime());
}

async function publishRun(ctx) {
  const records = ctx.attempts.list();
  const now = ctx.clock.now().getTime();
  if (records.some((r) => r.heldUntil && Date.parse(r.heldUntil) > now)) {
    return ctx.log.info('Another run is still working on a card; nothing to do.');
  }
  const { waiting, done } = await settle(ctx, records);
  if (done) return undefined;
  const cards = await approvedCards(ctx);
  if (!waiting.length && !cards.length) return ctx.log.info('No cards approved for publishing.');

  const wait = await gapRemaining(ctx);
  if (wait > 0) {
    const next = waiting[0]?.page || cards[0];
    return ctx.log.info(`${ctx.dryRun ? '[dry-run] ' : ''}Too early for "${getTitle(next)}": posts are spaced ${ctx.gapHours} h apart, ${Math.ceil(wait / 60_000)} min to go.`);
  }
  for (const item of waiting) {
    if (await resume(ctx, item)) return undefined;
  }
  if (cards.length) await publishNew(ctx, cards[0]);
  return undefined;
}

/**
 * One poll. Every outside effect comes in through `deps`, so tests can fake all of it.
 * @returns {Promise<{ code: 0 | 1 }>}
 */
export async function runPublisher(deps) {
  const ctx = {
    checks: runPrePublishChecks, gapHours: MIN_GAP_HOURS, dryRun: false, log: { info: console.log, error: console.error },
    ...deps,
    failures: [],
  };
  try {
    await publishRun(ctx);
  } catch (e) {
    fail(ctx, e.message);
  }
  return { code: ctx.failures.length ? 1 : 0 };
}

/* ── real dependencies ─────────────────────────────────────── */

function notionAdapter(dbId) {
  return {
    // LinkedIn cards share this database and the same approval status.
    query: () => queryDatabase(dbId, {
      and: [
        { property: 'Status', select: { equals: 'Approved For Publishing' } },
        { property: 'Type', select: { does_not_equal: 'LinkedIn' } },
      ],
    }, [{ timestamp: 'created_time', direction: 'ascending' }]),
    async get(pageId) {
      try {
        const page = await notionRequest('GET', `/pages/${pageId}`);
        return page.archived || page.in_trash ? null : page;
      } catch (e) {
        if (e.message.includes('object_not_found')) return null;
        throw e;
      }
    },
    update: updatePage,
  };
}

function stagedFiles(siteUrl, socialDir = path.join(__dirname, 'social')) {
  return {
    slides(name) {
      const dir = path.join(socialDir, name);
      if (!fs.existsSync(dir)) return null;
      return fs.readdirSync(dir).filter((f) => f.endsWith('.png')).sort().map((f) => `${siteUrl}/social/${name}/${f}`);
    },
    captionFile(name) {
      const dir = path.join(socialDir, name);
      // A card that carries its caption does not need the file at all.
      return fs.existsSync(path.join(dir, 'caption.txt')) ? readCaption(dir) : '';
    },
  };
}

async function main() {
  // Missing setup is not a card's fault, so it is checked before any card is touched.
  const dbId = process.env.NOTION_IG_DB_ID;
  if (!dbId) throw new Error('Missing NOTION_IG_DB_ID in .env.');
  if (!process.env.NOTION_API_KEY) throw new Error('Missing NOTION_API_KEY in .env.');
  const siteUrl = (process.env.SITE_URL || '').replace(/\/$/, '');
  if (!siteUrl) throw new Error('SITE_URL missing from .env: needed to build public media URLs.');

  const dryRun = process.argv.includes('--dry-run');
  const run = () => runPublisher({
    notion: notionAdapter(dbId),
    graph: instagramClient(requireEnv()),
    clock: { now: () => new Date(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
    attempts: createAttemptStore(),
    files: stagedFiles(siteUrl),
    gapHours: minGapHours(),
    checks: createChecks({ queryCards: (filter) => queryDatabase(dbId, filter), mode: checksMode() }),
    dryRun,
  });
  const { ran, result } = dryRun ? { ran: true, result: await run() } : await withPublishLock(run);
  if (!ran) return console.log('Another publisher run is active; nothing to do.');
  process.exitCode = result.code;
  return undefined;
}

// Entrypoint guard: importing this module (tests) must not poll Notion or publish.
const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`\nFailed: ${err.message}`);
    process.exit(1);
  });
}
