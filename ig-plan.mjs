/**
 * ig-plan.mjs
 * Plans the next four weeks of Instagram and shows the plan to Jorge. Meant to run once a
 * week, on Sunday evening, before the Reel kits of the new week are made. No Claude call,
 * so it costs nothing.
 *
 * It reads the idea bank, the usage ledger and the cards published in the last 90 days,
 * and writes plan.json (igDataDir()) and one Notion page. It never writes to the ledger:
 * the job that really uses an idea does that. Slots already in the plan stay, except when
 * their idea was used, left the bank or broke the 90-day rule; those are replaced and
 * reported. The rules for choosing are in ig-plan-build.mjs.
 *
 * Usage:
 *   node ig-plan.mjs [--dry-run] [--weeks 4] [--from YYYY-MM-DD]
 *   --from     the plan starts on the first Monday on or after this day (default: tomorrow)
 *   --dry-run  print the plan, write nothing
 *
 * Env: NOTION_API_KEY, NOTION_IG_DB_ID (published cards; a dry run can do without them),
 * NOTION_IG_PLAN_PAGE_ID (optional, the page that shows the plan).
 */

import './load-env.mjs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { saoPauloDay, shiftDay } from './ig-account-metrics.mjs';
import { cardFromNotion } from './ig-checks.mjs';
import { igDataDir, resolveDataDir } from './ig-data-dir.mjs';
import { buildPlan } from './ig-plan-build.mjs';
import { readPlan, saveJson } from './ig-plan-file.mjs';
import { renderPlan, updatePlanPage } from './ig-plan-page.mjs';
import { notionRequest, queryDatabase } from './notion-api.mjs';
import { loadBank, loadUsed } from './pick-photo-topic.mjs';
import { recentFilter } from './publish-checks.mjs';

const DEFAULT_WEEKS = 4;
const MAX_WEEKS = 12;

const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v ?? '') && new Date(`${v}T12:00:00Z`).toJSON()?.slice(0, 10) === v;

/** `today` is a São Paulo day. A plan cannot start in the past. */
export function parseArgs(argv, today) {
  const args = { dryRun: false, weeks: DEFAULT_WEEKS, from: shiftDay(today, 1) };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--weeks') args.weeks = Number(argv[++i]);
    else if (argv[i] === '--from') args.from = argv[++i];
    else throw new Error(`unknown argument "${argv[i]}"`);
  }
  if (!Number.isInteger(args.weeks) || args.weeks < 1 || args.weeks > MAX_WEEKS) throw new Error(`--weeks must be a whole number from 1 to ${MAX_WEEKS}`);
  if (!isDay(args.from)) throw new Error('--from must be a day as YYYY-MM-DD');
  if (args.from < today) throw new Error(`--from cannot be before today (${today})`);
  return args;
}

/** One planner run with everything it needs passed in. */
export async function runPlanner({ ideas, used, cards, now, from, weeks, dataDir, pageId, request, dryRun = false, log = console.log }) {
  const file = path.join(dataDir, 'plan.json');
  const { plan: previous, problem, damaged } = readPlan(file);
  if (problem) log(`Previous plan: ${problem}`);
  if (damaged && !dryRun) {
    fs.copyFileSync(file, path.join(dataDir, 'plan.damaged.json'));
    log('  Making a new one. The damaged file is kept as plan.damaged.json');
  }

  const { plan, start, changes } = buildPlan({ ideas, used, cards, previous, now, from, weeks });
  const { text, blocks } = renderPlan(plan, ideas, { from: start, changes });
  log(`\n${text}\n`);
  const summary = { success: true, dryRun, start, weeks: plan.weeks.length, changes: changes.length };
  if (dryRun) {
    log(`Dry run: plan.json not written, Notion page ${pageId ? 'not updated' : 'not set up (NOTION_IG_PLAN_PAGE_ID)'}`);
    return summary;
  }

  saveJson(file, plan);
  log(`Written: ${file}`);
  if (!pageId) {
    log('Notion: skipped, NOTION_IG_PLAN_PAGE_ID is not set');
    return summary;
  }
  try {
    await updatePlanPage({ pageId, blocks, stateFile: path.join(dataDir, 'plan-page.json'), request, log });
  } catch (err) {
    throw new Error(`plan.json is saved, but the Notion page was not fully updated: ${err.message}`);
  }
  log('Notion: page updated');
  return summary;
}

/** Without the published cards the plan could repeat a subject, so a real run needs them. */
async function publishedCards(now, dryRun) {
  const dbId = process.env.NOTION_IG_DB_ID;
  const missing = [!dbId && 'NOTION_IG_DB_ID', !process.env.NOTION_API_KEY && 'NOTION_API_KEY'].filter(Boolean);
  if (missing.length && !dryRun) throw new Error(`Missing ${missing.join(' and ')} in .env: the published cards cannot be read.`);
  if (missing.length) {
    console.warn(`[warn] ${missing.join(' and ')} not set: this dry run ignores the published cards`);
    return [];
  }
  return (await queryDatabase(dbId, recentFilter(now))).map(cardFromNotion);
}

async function main() {
  const now = new Date();
  const { dryRun, weeks, from } = parseArgs(process.argv.slice(2), saoPauloDay(now));
  const ideas = loadBank();
  const used = loadUsed();
  const cards = await publishedCards(now, dryRun);
  console.log(`Ideas in the bank: ${ideas.length} | ledger entries: ${used.usedIds.length} | cards published in 90 days: ${cards.length}`);
  const summary = await runPlanner({
    ideas, used, cards, now, from, weeks, dryRun,
    dataDir: dryRun ? resolveDataDir() : igDataDir(),
    pageId: process.env.NOTION_IG_PLAN_PAGE_ID || null,
    request: notionRequest,
  });
  console.log(JSON.stringify(summary));
}

// Entrypoint guard: importing this module (tests) must not read Notion or write a plan.
const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`\nFailed: ${err.message}`);
    process.exit(1);
  });
}
