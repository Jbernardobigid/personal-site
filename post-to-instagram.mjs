/**
 * post-to-instagram.mjs
 * Publishes carousels, single images, and Reels to Instagram via the Graph API.
 *
 * Media must be reachable at a public URL. Images are staged into social/
 * (committed → served by Vercel at SITE_URL/social/...). Reel videos need an
 * externally hosted URL until the VPS serves media (Phase 2 of the plan).
 *
 * Usage:
 *   node post-to-instagram.mjs check
 *   node post-to-instagram.mjs stage carousels/2026-06-11-some-slug
 *   node post-to-instagram.mjs publish-carousel 2026-06-11-some-slug [--dry-run]
 *   node post-to-instagram.mjs publish-reel --video-url <url> [--caption-file <file>] [--dry-run]
 *
 * Flow: stage → git commit + push social/ → wait for Vercel deploy → publish-carousel.
 *
 * Imported functions throw; only the command line exits. publish-approved.mjs builds
 * its own publish sequence from instagramClient() and waitForContainer().
 */

import './load-env.mjs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// graph.facebook.com = Facebook-login flavor (Page-linked); graph.instagram.com = Instagram-login flavor
const API_BASE = (process.env.INSTAGRAM_API_BASE || 'https://graph.facebook.com').replace(/\/$/, '');
const GRAPH = `${API_BASE}/v23.0`;
const IS_IG_LOGIN = API_BASE.includes('graph.instagram.com');
const SOCIAL_DIR = path.join(__dirname, 'social');
const SITE_URL = (process.env.SITE_URL || '').replace(/\/$/, '');

const REEL_STATUS_POLL_MS = 10_000;
const REEL_STATUS_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 60_000;
export const MAX_CAROUSEL_SLIDES = 10;
// Graph error codes that mean "something broke on Meta's side", not "your request was refused".
const UNKNOWN_OUTCOME_CODES = [-2, -1, 1, 2];

/* ── Graph API helpers ─────────────────────────────────────── */

/** A wrong invocation or missing setup. The command line prints it as is and exits 1. */
export class UsageError extends Error {}

export function requireEnv() {
  const token = process.env.INSTAGRAM_ACCESS_TOKEN;
  const igUserId = process.env.INSTAGRAM_USER_ID;
  if (!token || !igUserId) {
    throw new UsageError('Missing INSTAGRAM_ACCESS_TOKEN / INSTAGRAM_USER_ID in .env.\nFollow docs/setup-meta-and-notion.md Part A, then retry.');
  }
  return { token, igUserId };
}

export async function graphCall(method, apiPath, params) {
  const url = new URL(`${GRAPH}${apiPath}`);
  const init = { method };
  if (method === 'GET') {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  } else {
    init.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    init.body = new URLSearchParams(params).toString();
  }
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  let body;
  try {
    body = await res.json();
  } catch (cause) {
    const msg = `Graph API ${method} ${apiPath} failed — unreadable reply (HTTP ${res.status})`;
    throw Object.assign(new Error(msg, { cause }), { status: res.status });
  }
  if (!res.ok || body.error) {
    const msg = body.error ? `${body.error.type}: ${body.error.message}` : `HTTP ${res.status}`;
    throw Object.assign(new Error(`Graph API ${method} ${apiPath} failed — ${msg}`), {
      status: res.status,
      graphError: body.error,
    });
  }
  return body;
}

/**
 * True only when a failed media_publish proves nothing went out: a 4xx that Graph
 * explains and does not call temporary. Timeouts, 5xx and unreadable replies do not.
 */
export function isDefiniteRejection(err) {
  const detail = err?.graphError;
  return !!detail && err.status >= 400 && err.status < 500
    && !detail.is_transient && !UNKNOWN_OUTCOME_CODES.includes(detail.code);
}

const TEMPORARY_CODES = [...UNKNOWN_OUTCOME_CODES, 4, 17, 32, 613];   // Meta's side, or a rate limit

/** True when the same request may well work in a few minutes: network, 5xx, rate limits. */
export function isTemporary(err) {
  if (['TimeoutError', 'AbortError'].includes(err?.name) || err?.message === 'fetch failed') return true;
  if (err?.status >= 500 || err?.status === 429) return true;
  return !!err?.graphError && (!!err.graphError.is_transient || TEMPORARY_CODES.includes(err.graphError.code));
}

async function assertUrlReachable(url) {
  const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!res.ok) {
    const msg = `Media URL not reachable (HTTP ${res.status}): ${url}\nDid you commit+push social/ and wait for the Vercel deploy?`;
    throw Object.assign(new Error(msg), { status: res.status });
  }
}

/* ── publishing steps ──────────────────────────────────────── */

async function createCarouselContainer(post, { urls, caption }) {
  console.log(`Creating ${urls.length} carousel item containers...`);
  const children = [];
  for (const u of urls) {
    const child = await post({ image_url: u, is_carousel_item: 'true' });
    children.push(child.id);
  }
  console.log('Creating carousel container...');
  return post({ media_type: 'CAROUSEL', children: children.join(','), caption });
}

/**
 * The Instagram calls a publish is made of.
 * @param {{ token: string, igUserId: string }} account
 * @param {typeof graphCall} [call]
 */
export function instagramClient({ token, igUserId }, call = graphCall) {
  const post = (params) => call('POST', `/${igUserId}/media`, { ...params, access_token: token });

  return {
    assertReachable: assertUrlReachable,

    /** Newest posts on the profile, whoever made them. */
    async newestMedia(limit) {
      const fields = limit === 1 ? 'id,timestamp' : 'id,timestamp,caption';
      const body = await call('GET', `/${igUserId}/media`, { fields, limit: String(limit), access_token: token });
      if (!Array.isArray(body.data)) throw new Error('Graph API returned no media list');
      return body.data;
    },

    /** @returns {Promise<string>} container id. kind: REELS | CAROUSEL | IMAGE */
    async createContainer({ kind, urls, videoUrl, caption }) {
      if (kind === 'CAROUSEL') return (await createCarouselContainer(post, { urls, caption })).id;
      console.log(kind === 'REELS' ? 'Creating Reel container...' : 'Creating single-image container...');
      const params = kind === 'REELS'
        ? { media_type: 'REELS', video_url: videoUrl, caption, share_to_feed: 'true' }
        : { image_url: urls[0], caption };
      return (await post(params)).id;
    },

    containerStatus: (containerId) => call('GET', `/${containerId}`, {
      fields: 'status_code,status',
      access_token: token,
    }),

    async publish(containerId) {
      const published = await call('POST', `/${igUserId}/media_publish`, {
        creation_id: containerId,
        access_token: token,
      });
      if (!published.id) throw new Error('media_publish replied without a media id');
      return published.id;
    },
  };
}

/**
 * Instagram fetches remote media asynchronously, and publishing before the container is
 * FINISHED returns "Media ID is not available". Poll until it settles or time runs out.
 * @param {(id: string) => Promise<{ status_code: string, status?: string }>} getStatus
 * @param {{ now?: () => number, sleep?: (ms: number) => Promise<void>, onPollError?: (e: Error) => void }} [options]
 *   Without onPollError a failed status request is thrown.
 * @returns {Promise<{ state: string, detail?: string }>} FINISHED | ERROR | EXPIRED | PUBLISHED | PENDING
 */
export async function waitForContainer(containerId, getStatus, {
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  onPollError,
} = {}) {
  const deadline = now() + REEL_STATUS_TIMEOUT_MS;
  while (now() < deadline) {
    try {
      const status = await getStatus(containerId);
      if (['FINISHED', 'ERROR', 'EXPIRED', 'PUBLISHED'].includes(status.status_code)) {
        return { state: status.status_code, detail: status.status };
      }
      console.log(`  processing (${status.status_code})...`);
    } catch (e) {
      if (!onPollError) throw e;
      onPollError(e);
    }
    await sleep(REEL_STATUS_POLL_MS);
  }
  return { state: 'PENDING' };
}

async function waitAndPublish(client, containerId) {
  const { state, detail } = await waitForContainer(containerId, client.containerStatus);
  if (state === 'ERROR') throw new Error(`Video processing failed: ${detail || 'no detail from API'}`);
  if (state === 'PENDING') throw new Error('Timed out waiting for video processing (5 min). Check the container status later.');
  if (state !== 'FINISHED') throw new Error(`Container is ${state}, nothing was published by this run.`);
  console.log('Publishing...');
  const mediaId = await client.publish(containerId);
  console.log(`Published. IG media id: ${mediaId}`);
  return mediaId;
}

/* ── check ─────────────────────────────────────────────────── */

async function cmdCheck() {
  const { token, igUserId } = requireEnv();
  // Instagram-login tokens introspect via /me; Facebook-login tokens via the IG user node
  const apiPath = IS_IG_LOGIN ? '/me' : `/${igUserId}`;
  const fields = IS_IG_LOGIN
    ? 'user_id,username,account_type,followers_count,media_count'
    : 'username,name,followers_count,media_count';
  const profile = await graphCall('GET', apiPath, { fields, access_token: token });
  console.log(`Connected as @${profile.username}${profile.account_type ? ` (${profile.account_type})` : ''}`);
  console.log(`Followers: ${profile.followers_count} · Posts: ${profile.media_count}`);
  if (IS_IG_LOGIN && String(profile.user_id) !== String(igUserId)) {
    console.warn(`Warning: token belongs to IG user ${profile.user_id}, but INSTAGRAM_USER_ID=${igUserId}. Update .env.`);
    return;
  }
  console.log('Token and account ID are valid.');
}

/* ── stage ─────────────────────────────────────────────────── */

export function cmdStage(carouselDir) {
  const srcDir = path.isAbsolute(carouselDir) ? carouselDir : path.join(__dirname, carouselDir);
  if (!fs.existsSync(srcDir)) {
    throw new UsageError(`Carousel folder not found: ${srcDir}`);
  }
  const id = path.basename(srcDir);
  const destDir = path.join(SOCIAL_DIR, id);
  fs.mkdirSync(destDir, { recursive: true });

  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.png') || f === 'caption.txt');
  if (!files.some((f) => f.endsWith('.png'))) {
    throw new UsageError(`No PNG slides found in ${srcDir}.`);
  }
  for (const f of files) {
    fs.copyFileSync(path.join(srcDir, f), path.join(destDir, f));
  }

  const pngs = files.filter((f) => f.endsWith('.png')).sort();
  console.log(`Staged ${pngs.length} slide(s) → social/${id}/`);
  for (const f of pngs) console.log(`  ${SITE_URL}/social/${id}/${f}`);
  console.log('\nNext: commit + push social/, wait for the Vercel deploy, then run:');
  console.log(`  node post-to-instagram.mjs publish-carousel ${id}`);
}

/* ── publish: carousel / single image ──────────────────────── */

export function readCaption(dir, captionFileArg) {
  const captionPath = captionFileArg
    ? (path.isAbsolute(captionFileArg) ? captionFileArg : path.join(__dirname, captionFileArg))
    : path.join(dir, 'caption.txt');
  if (!fs.existsSync(captionPath)) {
    throw new UsageError(`Caption file not found: ${captionPath}`);
  }
  const raw = fs.readFileSync(captionPath, 'utf8');
  // generate-carousel.mjs wraps the actual caption between ───── divider lines,
  // with a metadata header above and a SLIDES footer below — publish only the middle.
  const parts = raw.split(/^─{5,}\s*$/m);
  if (parts.length >= 3) return parts[1].trim();
  return raw.trim();
}

/**
 * @param {string} id staged folder name under social/
 * @param {{ dryRun?: boolean, captionFile?: string, caption?: string }} [options]
 *   caption: publish this text instead of reading caption.txt. The approval poller
 *   passes the Notion card's caption, so edits made during review are what goes live.
 */
export async function cmdPublishCarousel(id, { dryRun, captionFile, caption: captionOverride } = {}) {
  const account = requireEnv();
  if (!SITE_URL) {
    throw new UsageError('SITE_URL missing from .env — needed to build public media URLs.');
  }
  const dir = path.join(SOCIAL_DIR, id);
  if (!fs.existsSync(dir)) {
    throw new UsageError(`Not staged: social/${id}/ — run the stage command first.`);
  }

  const pngs = fs.readdirSync(dir).filter((f) => f.endsWith('.png')).sort();
  if (pngs.length === 0) {
    throw new UsageError(`No PNGs in social/${id}/.`);
  }
  if (pngs.length > MAX_CAROUSEL_SLIDES) {
    throw new UsageError(`Instagram allows at most ${MAX_CAROUSEL_SLIDES} slides; found ${pngs.length}.`);
  }

  const caption = captionOverride ?? readCaption(dir, captionFile);
  const urls = pngs.map((f) => `${SITE_URL}/social/${id}/${f}`);

  if (dryRun) {
    console.log('[dry-run] Would publish', pngs.length === 1 ? 'single image:' : `carousel of ${pngs.length}:`);
    for (const u of urls) console.log(`  ${u}`);
    console.log(`[dry-run] Caption (${caption.length} chars): ${caption.slice(0, 120)}...`);
    return;
  }

  console.log('Verifying media URLs are live...');
  for (const u of urls) await assertUrlReachable(u);

  const client = instagramClient(account);
  const kind = urls.length === 1 ? 'IMAGE' : 'CAROUSEL';
  const containerId = await client.createContainer({ kind, urls, caption });
  console.log('Waiting for Instagram to process the container...');
  return waitAndPublish(client, containerId);
}

/* ── publish: reel ─────────────────────────────────────────── */

export async function cmdPublishReel({ videoUrl, captionFile, caption, dryRun }) {
  const account = requireEnv();
  if (!videoUrl) {
    throw new UsageError('Missing --video-url <public mp4 url>.');
  }
  let captionText = caption || '';
  if (captionFile) {
    const p = path.isAbsolute(captionFile) ? captionFile : path.join(__dirname, captionFile);
    if (!fs.existsSync(p)) {
      throw new UsageError(`Caption file not found: ${p}`);
    }
    captionText = fs.readFileSync(p, 'utf8').trim();
  }

  if (dryRun) {
    console.log(`[dry-run] Would publish Reel from: ${videoUrl}`);
    console.log(`[dry-run] Caption (${captionText.length} chars): ${captionText.slice(0, 120)}...`);
    return;
  }

  const client = instagramClient(account);
  const containerId = await client.createContainer({ kind: 'REELS', videoUrl, caption: captionText });
  console.log('Waiting for Instagram to process the video...');
  return waitAndPublish(client, containerId);
}

/* ── CLI ───────────────────────────────────────────────────── */

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') flags.dryRun = true;
    else if (argv[i] === '--video-url') flags.videoUrl = argv[++i];
    else if (argv[i] === '--caption-file') flags.captionFile = argv[++i];
    else if (argv[i] === '--caption') flags.caption = argv[++i];
    else flags._.push(argv[i]);
  }
  return flags;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);

  switch (command) {
    case 'check':
      await cmdCheck();
      break;
    case 'stage':
      if (!flags._[0]) {
        console.error('Usage: node post-to-instagram.mjs stage <carousel-folder>');
        process.exit(1);
      }
      cmdStage(flags._[0]);
      break;
    case 'publish-carousel':
      if (!flags._[0]) {
        console.error('Usage: node post-to-instagram.mjs publish-carousel <staged-id> [--caption-file <file>] [--dry-run]');
        process.exit(1);
      }
      await cmdPublishCarousel(flags._[0], flags);
      break;
    case 'publish-reel':
      await cmdPublishReel(flags);
      break;
    default:
      console.error('Commands: check | stage <dir> | publish-carousel <id> | publish-reel --video-url <url>');
      process.exit(1);
  }
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  main().catch((err) => {
    console.error(err instanceof UsageError ? err.message : `\nFailed: ${err.message}`);
    process.exit(1);
  });
}
