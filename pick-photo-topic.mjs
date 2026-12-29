/**
 * pick-photo-topic.mjs
 * Picks one idea from cycling-topics-bank.json for a "photo day" post — the
 * single-image counterpart to cycling-topics.mjs's Reel picks. Shares the SAME
 * bank and usage ledger (cycling-topics-used.json) so photo-day and Reel picks
 * never repeat each other's ideas, and the diversity floor sees both streams.
 * Restricted to categories suited to a single still image (humor, identity,
 * history, gear) rather than the narrated multi-beat categories Reels use.
 *
 * Rotation: never-used ideas first, and nothing whose id, topic or person was
 * picked in the last 90 days (topic-rotation.mjs). If nothing qualifies, the
 * least recently used idea goes out with a warning, so the day still has a post.
 *
 * Plan: when ig-plan.mjs planned an idea for today and it still passes that rule, it
 * is used. Any other case (no plan, damaged plan, idea gone or used) is logged and the
 * script picks by itself, as described above.
 *
 * No LLM call here — the creative extraction happens in generate-carousel.mjs's
 * own Claude call. This script is a deterministic, $0 selector.
 *
 * Output: photo-topic.json (root, gitignored) — { idea, category, photo, bankId,
 * format, formatWhy, pillar, objective, topic, people, sources } — consumed by
 * photo-day.mjs.
 *
 * Usage:
 *   node pick-photo-topic.mjs            (pick, mark used, write photo-topic.json)
 *   node pick-photo-topic.mjs --dry-run  (pick + write photo-topic.json, but don't mark used)
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { predictedShape, routeFormat, shapeOfFormat } from './photo-day-format.mjs';
import { rotationPool, recordPick, ideaPillar, ROTATION_DAYS } from './topic-rotation.mjs';
import { plannedSlot, readPlan } from './ig-plan-file.mjs';
import { saoPauloDay } from './ig-account-metrics.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BANK_PATH = path.join(__dirname, 'cycling-topics-bank.json');
const USED_PATH = path.join(__dirname, 'cycling-topics-used.json');
const OUT_PATH = path.join(__dirname, 'photo-topic.json');

// Categories suited to a single still image: personal, visual, punchy — not the
// narrated multi-beat categories (tips/advocacy/mind/community/strava) Reels use.
const PHOTO_DAY_CATEGORIES = ['humor', 'identity', 'history', 'gear'];
export const suitsPhoto = (idea) => PHOTO_DAY_CATEGORIES.includes(idea.category);

const RECENT_TITLES_KEPT = 12;
const RECENT_SHAPES_KEPT = 4;

function fail(msg) {
  console.error(`Failed: ${msg}`);
  console.log(JSON.stringify({ success: false, error: msg }));
  process.exit(1);
}

export function loadBank() {
  const bank = JSON.parse(fs.readFileSync(BANK_PATH, 'utf8'));
  if (!Array.isArray(bank.ideas) || bank.ideas.length === 0) fail('idea bank empty');
  return bank.ideas;
}

// Only a missing file means "no history". An unreadable one must stop the run,
// otherwise the next save would overwrite the whole history with one pick.
export function loadUsed() {
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(USED_PATH, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`cannot read ${path.basename(USED_PATH)}: ${err.message}`);
  }
  return {
    ...stored,
    usedIds: stored.usedIds ?? [],
    recentTitles: stored.recentTitles ?? [],
    recentCategories: stored.recentCategories ?? [],
    recentShapes: stored.recentShapes ?? [],
  };
}

function saveUsed(used, idea, shape, now) {
  const next = recordPick({
    ...used,
    usedIds: [...used.usedIds, idea.id],
    recentTitles: [...used.recentTitles, idea.idea].slice(-RECENT_TITLES_KEPT),
    recentCategories: [...used.recentCategories, idea.category].slice(-4),
    recentShapes: [...used.recentShapes, shape].slice(-RECENT_SHAPES_KEPT),
  }, idea, now);
  fs.writeFileSync(USED_PATH, JSON.stringify(next, null, 2), 'utf8');
}

// Same diversity-floor philosophy as cycling-topics.mjs's pickCandidates: the
// previous pick's category is excluded when alternatives exist, so the photo-day
// + Reel streams together can't collapse onto one winning category. Spreads
// evenly across categories (not a uniform pick over the pool) so identity's
// larger idea count doesn't dominate every draw.
export function pickIdea(ideas, used, now = new Date()) {
  const lastCategory = used.recentCategories?.at(-1) ?? null;
  const lastShape = used.recentShapes?.at(-1) ?? null;
  const rotation = rotationPool(ideas.filter(suitsPhoto), used, now);
  let pool = rotation.eligible;
  const { status } = rotation;
  if (lastCategory) {
    const withoutLast = pool.filter(i => i.category !== lastCategory);
    if (withoutLast.length > 0) pool = withoutLast;
  }
  // Shape floor, the second axis. The category floor above can't see that humor
  // and gear both route to the enumeration carousel, so on its own it happily
  // ships carousel after carousel (2026-08-08/09/10). Ideas whose shape is still
  // undecided at pick time (predictedShape === null) are never excluded here -
  // the editorial filter owns that call, and pretending to know it would starve
  // the pool for no reason.
  if (lastShape) {
    const withoutShape = pool.filter(i => predictedShape(i, lastShape) !== lastShape);
    if (withoutShape.length > 0) pool = withoutShape;
  }
  const byCategory = new Map();
  for (const idea of pool) {
    const list = byCategory.get(idea.category) ?? [];
    byCategory.set(idea.category, [...list, idea]);
  }
  const categories = [...byCategory.keys()];
  const category = categories[Math.floor(Math.random() * categories.length)];
  const options = byCategory.get(category);
  const idea = options[Math.floor(Math.random() * options.length)];
  return { idea, status };
}

/** Today's idea from the plan as { idea, why }. A null idea means: pick as usual, and why. */
export function plannedIdea(ideas, used, { plan, problem }, now = new Date()) {
  const no = (why) => ({ idea: null, why });
  if (!plan) return no(problem);
  const day = saoPauloDay(now);
  const slot = plannedSlot(plan, day, 'static');
  if (!slot) return no(`no photo post planned for ${day}`);
  const idea = ideas.find(i => i.id === slot.ideaId);
  if (!idea) return no(`planned idea ${slot.ideaId} is not in the bank`);
  if (!suitsPhoto(idea)) return no(`planned idea ${idea.id} (${idea.category}) does not suit a still photo`);
  if (rotationPool([idea], used, now).status === 'forced') {
    return no(`planned idea ${idea.id}, its topic or its person was used in the last ${ROTATION_DAYS} days`);
  }
  return { idea, why: `planned for ${day}` };
}

function main() {
  const dryRun = process.argv.includes('--dry-run');
  const ideas = loadBank();
  const used = loadUsed();
  const lastShape = used.recentShapes.at(-1) ?? null;
  const now = new Date();

  const planned = plannedIdea(ideas, used, readPlan(), now);
  console.log(planned.idea ? `Plan: using ${planned.idea.id}, ${planned.why}` : `Plan: not used (${planned.why}), picking as usual`);
  const { idea, status } = planned.idea ? { idea: planned.idea, status: 'planned' } : pickIdea(ideas, used, now);
  if (!idea) fail('no idea in the photo-day categories');
  if (status === 'forced') {
    console.warn(`[warn] every photo-day idea was used in the last ${ROTATION_DAYS} days. Repeating the least recently used one: ${idea.id}. Add ideas to the bank.`);
  }
  // Routing happens here, not in photo-day.mjs, because it depends on lastShape
  // and the ledger has already been advanced by the time the builder reads it.
  // photo-day.mjs consumes the decision instead of recomputing it.
  const { format, why } = routeFormat(idea, lastShape);
  const shape = shapeOfFormat(format);
  console.log(`Picked: [${idea.id}] (${idea.category}) ${idea.idea}${status === 'rested' ? ' (no unused idea left: rested 90+ days or undated, stalest half)' : ''}`);
  console.log(`  Shape: ${format ?? 'undecided (editorial filter)'} — ${why}${lastShape ? ` | last post was ${lastShape}` : ''}`);
  if (idea.photo) console.log(`  Photo pin: ${idea.photo}`);

  const topic = {
    idea: idea.idea, category: idea.category, photo: idea.photo ?? null, bankId: idea.id, format, formatWhy: why,
    pillar: ideaPillar(idea), objective: idea.objective ?? null, topic: idea.topic ?? null,
    people: idea.people ?? [], sources: idea.sources ?? [],
  };
  fs.writeFileSync(OUT_PATH, JSON.stringify(topic, null, 2), 'utf8');
  if (!dryRun) saveUsed(used, idea, shape, now);

  console.log(`\nWritten: photo-topic.json${dryRun ? ' (dry run — bank id NOT marked used)' : ` (bank id ${idea.id} marked used)`}`);
  console.log(JSON.stringify({ success: true, dryRun, bankId: idea.id, category: idea.category }));
}

// Entrypoint guard: importing this module (tests) must not pick or burn an idea.
const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    fail(err.message);
  }
}
