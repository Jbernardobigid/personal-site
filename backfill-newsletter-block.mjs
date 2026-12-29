/**
 * backfill-newsletter-block.mjs: put the newsletter block into published posts.
 *
 * Posts are never edited by hand (CLAUDE.md) and regenerating them would rewrite the
 * essays, so this inserts the generator's own block between markers and touches nothing
 * else. Running it again updates an old block or does nothing. If one file does not look
 * as expected, no file is written.
 *
 *   node backfill-newsletter-block.mjs                 report only (same as --dry-run)
 *   node backfill-newsletter-block.mjs --apply         write blog/posts (needs BLOCK_IN_POSTS)
 *   node backfill-newsletter-block.mjs --dir <folder>  another folder, e.g. a copy
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { BLOCK_IN_POSTS, insertNewsletterBlock } from './newsletter-block.mjs';

const POSTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'blog', 'posts');

/** Published posts only get the block once new posts do too. Copies are always fine. */
export function assertMayWrite({ dir, blockInPosts = BLOCK_IN_POSTS }) {
  if (path.resolve(dir) === POSTS_DIR && !blockInPosts) {
    throw new Error('the block is still switched off for posts: set BLOCK_IN_POSTS to true in newsletter-block.mjs first');
  }
}

/** @returns {{ total: number, changed: string[], failed: { filename: string, reason: string }[] }} */
export function backfill({ dir, apply }) {
  const filenames = fs.readdirSync(dir).filter((f) => f.endsWith('.html')).sort();
  const failed = [];
  const rewritten = [];
  for (const filename of filenames) {
    const html = fs.readFileSync(path.join(dir, filename), 'utf8');
    try {
      const next = insertNewsletterBlock(html);
      if (next !== html) rewritten.push({ filename, html: next });
    } catch (err) {
      failed.push({ filename, reason: err.message });
    }
  }
  if (apply && !failed.length) {
    for (const { filename, html } of rewritten) fs.writeFileSync(path.join(dir, filename), html, 'utf8');
  }
  return { total: filenames.length, changed: rewritten.map((r) => r.filename), failed };
}

function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply') && !args.includes('--dry-run');
  const dirAt = args.indexOf('--dir');
  if (dirAt >= 0 && !args[dirAt + 1]) throw new Error('--dir needs a folder');
  const dir = dirAt >= 0 ? path.resolve(args[dirAt + 1]) : POSTS_DIR;

  if (apply) assertMayWrite({ dir });
  const { total, changed, failed } = backfill({ dir, apply });
  for (const filename of changed) console.log(`${apply && !failed.length ? 'updated' : 'would update'}  ${filename}`);
  for (const { filename, reason } of failed) console.error(`cannot update ${filename}: ${reason}`);
  if (failed.length) throw new Error(`${failed.length} of ${total} post(s) do not look as expected, nothing was written`);
  console.log(`\n${changed.length} of ${total} post(s) ${apply ? 'updated' : 'would change. Dry run, nothing written. Use --apply to write.'}`);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    console.error(`\nFailed: ${err.message}`);
    process.exitCode = 1;
  }
}
