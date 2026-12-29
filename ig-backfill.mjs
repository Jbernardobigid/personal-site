/**
 * ig-backfill.mjs
 * One-off: stores posts published since a date as LIFE snapshots with their real age,
 * marked backfilled, so they are never mixed with the day-N numbers. Safe to run twice.
 *
 * Usage:  node ig-backfill.mjs --since 2026-01-01 [--from-file export.json]
 *                              [--taken-at <ISO date the export was read>] [--dry-run]
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { openStore } from './ig-store.mjs';
import { formatOf } from './ig-metric-sets.mjs';
import { igDataDir, resolveDataDir } from './ig-data-dir.mjs';
import { createGraphClient, listMedia, cardsByMediaId, readInsights } from './ig-collect.mjs';

const HOUR_MS = 3_600_000;
const ORIGINS = { manual: 'Jorge', pipeline: 'Pipeline' };

/**
 * An export is an array, or { pulledAt, posts }. Ages depend on when it was read:
 * an explicit date, else pulledAt, else the file's date.
 */
export function readExport(file, { takenAt } = {}) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const items = Array.isArray(data) ? data : data.posts;
  if (!Array.isArray(items)) throw new Error(`${file} holds no list of posts`);
  return { items, takenAt: new Date(takenAt || data.pulledAt || fs.statSync(file).mtime).toISOString() };
}

async function insightsFor(ctx, item) {
  if (ctx.fromFile) {
    return item.insights && Object.keys(item.insights).length ? { metrics: item.insights } : { skipped: 'noInsights' };
  }
  return readInsights(ctx, item.id, formatOf(item));
}

async function backfillOne(ctx, item) {
  const known = ctx.known.get(item.id);
  const card = ctx.cards?.get(item.id);
  const exported = ORIGINS[item.origin] || item.origin;
  const post = {
    mediaId: item.id, permalink: item.permalink, publishedAt: item.timestamp, format: formatOf(item),
    origin: known?.origin || (card ? card.origin || 'Pipeline' : exported || (ctx.cards ? 'Jorge' : null)),
    caption: item.caption, notionPageId: card?.pageId,
  };
  if (ctx.done.has(item.id)) {
    ctx.summary.already++;
    return;
  }
  const result = await insightsFor(ctx, item);
  if (result.skipped === 'gone') {
    ctx.summary.gone++;
    return;
  }
  ctx.write(() => ctx.store.upsertPost(post));
  if (result.skipped) {
    ctx.summary.noInsights++;
    return;
  }
  for (const name of result.unsupported || []) ctx.unsupported.add(`${post.format}: ${name}`);
  const takenAt = ctx.takenAt || ctx.clock().toISOString();
  const ageHours = Math.round(((Date.parse(takenAt) - Date.parse(item.timestamp)) / HOUR_MS) * 100) / 100;
  ctx.write(() => ctx.store.saveSnapshot({ mediaId: item.id, horizon: 'LIFE', takenAt, ageHours, metrics: result.metrics, backfilled: true }));
  ctx.summary.saved++;
}

/**
 * @returns {Promise<{ ok: boolean, failures: string[], summary: object }>}
 *   With dryRun, summary.saved counts what would be saved.
 */
export async function backfill({
  since, store, fromFile, takenAt, graphCall, notion, token,
  clock = () => new Date(), sleep, dryRun = false, log = console.log,
}) {
  const startedAt = clock().toISOString();
  const from = Date.parse(`${since}T00:00:00-03:00`);
  if (Number.isNaN(from)) throw new Error(`--since must be a date like 2026-01-01, got "${since}"`);
  const ctx = {
    store, fromFile, token, clock,
    graph: fromFile ? undefined : createGraphClient(graphCall, { sleep }),
    write: dryRun ? () => {} : (fn) => fn(),
    unsupported: new Set(),
    summary: { saved: 0, already: 0, noInsights: 0, gone: 0 },
  };
  const failures = [];
  const source = fromFile ? readExport(fromFile, { takenAt }) : { items: await listMedia(ctx.graph, token, { stopBefore: from }) };
  ctx.takenAt = source.takenAt;
  if (source.takenAt) log(`Ages are measured at ${source.takenAt}.`);
  ctx.known = new Map(store.posts().map((p) => [p.mediaId, p]));
  ctx.done = new Set(store.snapshots({ horizon: 'LIFE', includeMissed: true }).map((s) => s.mediaId));
  try {
    ctx.cards = notion ? await cardsByMediaId(notion) : null;
  } catch (err) {
    failures.push(`Notion cards: ${err.message}`);
  }
  const wanted = source.items.filter((m) => Date.parse(m.timestamp) >= from && !['STORY', 'AD'].includes(m.media_product_type));
  await Promise.all(wanted.map(async (item) => {
    try {
      await backfillOne(ctx, item);
    } catch (err) {
      failures.push(`post ${item.id}: ${err.message}`);
    }
  }));
  // Old posts may lack newer metrics: worth a note, not a failure.
  for (const name of ctx.unsupported) log(`Saved without an unsupported metric (${name}).`);
  const ok = failures.length === 0;
  ctx.write(() => store.saveRun({ job: 'ig-backfill', startedAt, ok, detail: { ...ctx.summary, failures } }));
  return { ok, failures, summary: ctx.summary };
}

const flag = (argv, name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);

/** Real dependencies for whatever the caller did not pass in. A file needs no Instagram access. */
async function withDefaults(deps, { fromFile, dryRun }) {
  const out = { ...deps };
  const needsApi = !fromFile && !out.graphCall;
  if (needsApi || (!out.store && !out.notion)) {
    await import('./load-env.mjs');
    if (needsApi) {
      out.token ??= process.env.INSTAGRAM_ACCESS_TOKEN;
      if (!out.token) throw new Error('INSTAGRAM_ACCESS_TOKEN not set');
      out.graphCall = (await import('./post-to-instagram.mjs')).graphCall;
    }
    if (!out.notion && process.env.NOTION_IG_DB_ID) {
      out.notion = { databaseId: process.env.NOTION_IG_DB_ID, queryDatabase: (await import('./notion-api.mjs')).queryDatabase };
    }
  }
  if (!out.store) {
    const file = path.join(dryRun ? resolveDataDir() : igDataDir(), 'ig-metrics.db');
    if (!dryRun) out.store = openStore(file);
    else out.store = fs.existsSync(file) ? openStore(file, { readOnly: true }) : openStore(':memory:');
  }
  return out;
}

/** @returns {Promise<number>} the exit code */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const { log = console.log, error = console.error } = deps;
  const dryRun = argv.includes('--dry-run');
  const since = flag(argv, '--since');
  const fromFile = flag(argv, '--from-file');
  const takenAt = flag(argv, '--taken-at');
  try {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since || '')) throw new Error('--since YYYY-MM-DD is required');
    if (fromFile && !fs.existsSync(fromFile)) throw new Error(`file not found: ${fromFile}`);
    const real = await withDefaults(deps, { fromFile, dryRun });
    const result = await backfill({ ...real, since, fromFile, takenAt, dryRun, log });
    log(`${dryRun ? '[dry-run] Nothing was written. ' : ''}${JSON.stringify(result.summary)}`);
    if (result.ok) return 0;
    error(`Failed: ${result.failures.length} problem(s)\n  ${result.failures.join('\n  ')}`);
    return 1;
  } catch (err) {
    error(`Failed: ${err.message}`);
    return 1;
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().then((code) => { process.exitCode = code; });
}
