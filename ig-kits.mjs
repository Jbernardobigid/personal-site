/**
 * ig-kits.mjs
 * Once a week, turns three ideas into Reel kits: a Notion card each, with hooks, on-screen
 * text, shots and caption, that Jorge films on his phone. The pipeline used to render
 * Reels itself; his own footage does better, so now it only prepares them.
 *
 * The ideas are the Reel slots of plan.json (ig-plan.mjs). Without a usable plan, or when
 * a planned idea was used meanwhile, it picks its own and says so. A run can be repeated:
 * the card name says which week and idea it is, and a week gets no more kits than days.
 * An idea is spent (cycling-topics-used.json) only once its card exists.
 *
 * Usage:  node ig-kits.mjs [--dry-run] [--count N] [--week YYYY-MM-DD] [--idea <id>]
 *   --dry-run  writes the kits with Claude and prints them; nothing goes to Notion or disk
 *   --week     any day of the week to prepare. Default: the coming one (on a Monday, the
 *              one starting that day)
 *   --idea     one kit, from this idea of the bank, even if the week is complete
 */

import './load-env.mjs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Anthropic from '@anthropic-ai/sdk';
import { igDataDir } from './ig-data-dir.mjs';
import { notionRequest, queryDatabase, getTitle, getDate } from './notion-api.mjs';
import { withPublishLock } from './publish-attempts.mjs';
import { writeChecked, writerNotes } from './ig-factcheck.mjs';
import { checkSources } from './ig-checks.mjs';
import {
  parseIdeaLabels, buildLabels, captionWarnings, chooseHashtags, loadHashtagHistory, saveHashtagHistory,
} from './ig-labels.mjs';
import { rotationPool, recordPick, ideaLabels, ROTATION_DAYS } from './topic-rotation.mjs';
import { writeKit, kitView } from './ig-kit-writer.mjs';
import { extrasLive } from './ig-extras.mjs';
import { kitElements } from './ig-real-elements.mjs';
import { kitPrefix, kitName, kitProperties, kitBlocks, kitText, createKitCard, missingColumns } from './ig-kit-card.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BANK_PATH = path.join(__dirname, 'cycling-topics-bank.json');
const LEDGER_PATH = path.join(__dirname, 'cycling-topics-used.json');

/** Days after Monday for Reels when the plan does not say: Tuesday, Friday, Sunday. */
export const REEL_DAYS = [1, 4, 6];
const WEEK_DAYS = [0, 1, 2, 3, 4, 5, 6];

// What a self-picked week is made of, one of each before any repeats. The categories left
// out (mind, strava, identity) lean on his own story, which a kit may not invent.
const KINDS = {
  humor: 'humor', tips: 'list', gear: 'list', advocacy: 'respect on the road',
  community: 'people and places', history: 'people and places',
};

const BRAND_TAGS = ['#JorgeBernardo'];
// Every kit is about riding, whatever its pillar. Used to fill a gap or break a tie.
const SPARE_TAGS = ['#CiclismoDeEstrada', '#VidaDeCiclista', '#CiclistaAmador', '#PedalDeManhã', '#CiclismoBrasil', '#GrupoDePedal'];
// Instagram's app takes 5 per post. chooseHashtags() may add one to these and the brand's.
const SUBJECT_TAGS = 3;
const RECENT_TAG_SETS = 5;

/* ── arguments and dates ───────────────────────────────────── */

const DAY_MS = 86_400_000;
const addDays = (day, n) => new Date(Date.parse(day) + n * DAY_MS).toISOString().slice(0, 10);
const weekday = (day) => new Date(day).getUTCDay();   // 0 is Sunday; a bare date is UTC midnight
const isDay = (text) => /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text)) && addDays(text, 0) === text;

export function comingMonday(now) {
  const today = now.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  return addDays(today, (8 - weekday(today)) % 7);
}

export function parseArgs(argv, now = new Date()) {
  const options = { dryRun: false, count: REEL_DAYS.length, week: comingMonday(now), ideaId: null };
  const readers = {
    '--count': (v) => { if (!/^[1-7]$/.test(v)) throw new Error('--count takes a number from 1 to 7'); return { count: Number(v) }; },
    '--week': (v) => { if (!isDay(v)) throw new Error('--week takes a date as YYYY-MM-DD'); return { week: addDays(v, -((weekday(v) + 6) % 7)) }; },
    '--idea': (v) => { if (!v || v.startsWith('--')) throw new Error('--idea takes the id of an idea in the bank'); return { ideaId: v }; },
  };
  const read = ([flag, ...rest], parsed) => {
    if (!flag) return parsed;
    if (flag === '--dry-run') return read(rest, { ...parsed, dryRun: true });
    // A misspelt --dry-run must not become a real run.
    if (!Object.hasOwn(readers, flag)) throw new Error(`unknown argument ${flag}`);
    return read(rest.slice(1), { ...parsed, ...readers[flag](rest[0] ?? '') });
  };
  return read(argv, options);
}

/* ── the plan and the week ─────────────────────────────────── */

const listOf = (value) => (Array.isArray(value) ? value.filter((v) => v !== null && typeof v === 'object') : []);

/**
 * This week's Reel slots. `reserved` is every idea the plan holds from this week on, for any
 * day; `note` says why there are no slots. A bad plan never throws.
 */
export function readPlan(file, week) {
  const none = (note, reserved = []) => ({ slots: [], reserved, note });
  let plan;
  try {
    plan = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return none(err.code === 'ENOENT' ? 'no plan.json yet' : `plan.json is unreadable (${err.message})`);
  }
  if (plan?.version !== 1) return none(`plan.json has a version this script does not know (${plan?.version})`);
  const weeks = listOf(plan.weeks);
  const reserved = weeks.filter((w) => w.start >= week).flatMap((w) => listOf(w.slots)).map((s) => s.ideaId).filter((id) => typeof id === 'string');
  const slots = listOf(weeks.find((w) => w.start === week)?.slots)
    .filter((s) => s.kind === 'reel' && typeof s.ideaId === 'string' && s.day >= week && s.day <= addDays(week, 6));
  return slots.length ? { slots, reserved, note: null } : none(`plan.json has no Reels for the week of ${week}`, reserved);
}

/** `count` days that should have a kit: the planned ones, then the usual Reel days. */
export function weekSlots(week, count, planned) {
  const spare = [...REEL_DAYS, ...WEEK_DAYS.filter((d) => !REEL_DAYS.includes(d))].map((d) => addDays(week, d))
    .filter((day) => !planned.some((s) => s.day === day))
    .map((day) => ({ day, ideaId: null, objective: null }));
  const byDay = (a, b) => a.day.localeCompare(b.day);
  const kept = [...planned].sort(byDay).slice(0, count);
  return [...kept, ...spare.slice(0, count - kept.length)].sort(byDay);
}

/**
 * Slots without a card. A card fills the slot of its idea, else the one of its day, else
 * any: Jorge may have moved it, and the week still has that kit.
 * @param {{ ideaId: string, day?: string|null }[]} existing
 */
export function openSlots(slots, existing) {
  const takeSlots = ({ open, cards }, fits) => cards.reduce((state, card) => {
    const at = state.open.findIndex((slot) => fits(slot, card));
    return at < 0 ? { ...state, cards: [...state.cards, card] } : { ...state, open: state.open.toSpliced(at, 1) };
  }, { open, cards: [] });
  const sameIdea = (slot, card) => slot.ideaId === card.ideaId;
  const sameDay = (slot, card) => slot.day === card.day;
  return [sameIdea, sameDay, () => true].reduce(takeSlots, { open: slots, cards: existing }).open;
}

/* ── ideas ─────────────────────────────────────────────────── */

const oneOf = (list, random) => list[Math.floor(random() * list.length)];
const usedLately = (idea, used, now) => rotationPool([idea], used, now).status === 'forced';

function pickIdea({ bank, used, taken, now, random, warn }) {
  const { eligible, status } = rotationPool(bank.filter((i) => Object.hasOwn(KINDS, i.category)), used, now);
  if (!eligible.length) throw new Error('no idea in the bank suits a kit');
  if (status === 'forced') warn(`  Warning: every idea for kits was used in the last ${ROTATION_DAYS} days, repeating the oldest. Add ideas to the bank.`);
  const kindOf = (idea) => KINDS[idea.category];
  const fresh = eligible.filter((i) => !taken.includes(kindOf(i)));
  const pool = fresh.length ? fresh : eligible;
  const kind = oneOf([...new Set(pool.map(kindOf))], random);
  const ofKind = pool.filter((i) => kindOf(i) === kind);
  const discovery = ofKind.filter((i) => i.objective === 'Discovery');   // what Reels are for
  return oneOf(discovery.length ? discovery : ofKind, random);
}

/** Gives every slot its idea: the planned one while it is still good, else a pick. */
export function chooseIdeas({ slots, bank, used, reserved = [], existing = [], now, random = Math.random, warn }) {
  const find = (id) => bank.find((i) => i.id === id);
  const planned = slots.map((slot) => {
    if (!slot.ideaId) return slot;
    const idea = find(slot.ideaId);
    if (idea && !usedLately(idea, used, now)) return { ...slot, idea };
    warn(`  Planned idea ${slot.ideaId} ${idea ? `was used in the last ${ROTATION_DAYS} days` : 'is not in the bank'}, picking another for ${slot.day}.`);
    return { ...slot, objective: null };
  });
  const free = bank.filter((i) => !reserved.includes(i.id));
  const kindsOf = (ideas) => ideas.map((i) => KINDS[i?.category]).filter(Boolean);
  const start = {
    done: [],
    used: planned.reduce((u, s) => (s.idea ? recordPick(u, s.idea, now) : u), used),
    taken: kindsOf([...existing.map((card) => find(card.ideaId)), ...planned.map((s) => s.idea)]),
  };
  return planned.reduce((state, slot) => {
    if (slot.idea) return { ...state, done: [...state.done, slot] };
    const idea = pickIdea({ bank: free, used: state.used, taken: state.taken, now, random, warn });
    return { done: [...state.done, { ...slot, idea }], used: recordPick(state.used, idea, now), taken: [...state.taken, ...kindsOf([idea])] };
  }, start).done;
}

/** cycling-topics-used.json, shared with photo day, which may write it while this runs. */
export function createLedger(file = LEDGER_PATH) {
  const load = () => {
    let used;
    try {
      used = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return { usedIds: [] };
      throw new Error(`cannot read ${path.basename(file)}: ${err.message}`);
    }
    if (used === null || typeof used !== 'object' || Array.isArray(used)) throw new Error(`${path.basename(file)} is not a ledger`);
    return used;
  };
  return {
    load,
    record(idea, now) {
      const used = load();
      const next = recordPick({ ...used, usedIds: [...(used.usedIds ?? []), idea.id] }, idea, now);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2), 'utf8');
      fs.renameSync(`${file}.tmp`, file);   // a killed run cannot leave half a ledger
    },
  };
}

/* ── one kit ───────────────────────────────────────────────── */

async function makeKit(deps, { name, slot, history }) {
  const { client, research, fetchPage, now, log, warn } = deps;
  const extras = extrasLive(now());
  const idea = parseIdeaLabels(JSON.stringify({ ...ideaLabels(slot.idea), ...(slot.objective ? { objective: slot.objective } : {}) }));
  const brief = { extras, idea: slot.idea.idea, objective: idea.labels.objective, recentTags: history.slice(-RECENT_TAG_SETS).map((h) => h.tags) };
  const { draft: kit, sources, personalClaims, warnings } = await writeChecked({
    client, idea: slot.idea.idea, ideaSources: idea.labels.sources, view: kitView, research, fetchPage, log, warn,
    write: (previous, problems, evidence) => writeKit(client, { ...brief, notes: writerNotes({ sources: evidence, problems, previous }) }),
  });
  const tags = chooseHashtags({ id: name, proposed: kit.hashtags.slice(0, SUBJECT_TAGS), pool: SPARE_TAGS, brand: BRAND_TAGS, history });
  // The rule the publisher applies too, so a refusal later is announced now.
  const unsourced = checkSources({ sources }, kit.caption).map((f) => `${f.message} ("${f.excerpt}")`);
  const labels = buildLabels({
    idea, hasBlogPost: false, photoRendered: false, hook: kit.hookType, cta: kit.cta, cover: kit.hooks[kit.recommended - 1].words,
    caption: kit.caption, sources, personalClaims, warnings: [...warnings, ...captionWarnings(kit.caption), ...unsourced], extras: false,
  });
  const planned = { origin: 'Kit', assetSource: 'Real video', ...(extras ? { realElements: kitElements({ kit, people: labels.people, category: slot.idea.category }) } : {}) };
  return {
    tags,
    entry: { name, day: slot.day, kit, caption: `${kit.caption}\n\n${tags.join(' ')}`, labels: { ...labels, ...planned } },
  };
}

async function saveKit({ notion, ledger, hashtags, now, log, warn }, { entry, tags, idea, schema }) {
  // Writing takes minutes. Another run may have made this card meanwhile.
  if ((await notion.cards(entry.name)).some((page) => getTitle(page) === entry.name)) return log(`  ${entry.name} is already in Notion.`);
  await createKitCard(entry, { databaseId: notion.databaseId, schema, request: notion.request, warn });
  log(`  Notion card created (Draft): ${entry.name}`);
  try {
    ledger.record(idea, now());
  } catch (err) {
    throw new Error(`the card was created but the idea was not recorded as used: ${err.message}. Run again to record it`);
  }
  try {
    hashtags.save({ id: entry.name, tags });
  } catch (err) {
    warn(`  Warning: hashtags not recorded, a later post may repeat them (${err.message})`);
  }
  return undefined;
}

/* ── the run ───────────────────────────────────────────────── */

function slotsToFill({ bank, planFile, now, random, log, warn }, { week, count, ideaId, existing, used }) {
  const plan = readPlan(planFile, week);
  if (ideaId) {
    const idea = bank.find((i) => i.id === ideaId);
    if (!idea) throw new Error(`idea ${ideaId} is not in the bank`);
    if (existing.some((card) => card.ideaId === ideaId)) return [];
    if (usedLately(idea, used, now())) warn(`  Warning: ${ideaId}, or its subject, was used in the last ${ROTATION_DAYS} days.`);
    const planned = plan.slots.find((s) => s.ideaId === ideaId);
    const days = weekSlots(week, REEL_DAYS.length, []);
    return [{ ...(planned ?? days.find((s) => !existing.some((card) => card.day === s.day)) ?? days[0]), idea }];
  }
  if (plan.note) log(`${plan.note}: choosing the ideas here.`);
  const slots = openSlots(weekSlots(week, count, plan.slots), existing);
  return chooseIdeas({ slots, bank, used, reserved: plan.reserved, existing, now: now(), random, warn });
}

/** Records ideas whose card exists but whose use was never written: that run stopped halfway. */
function recordMissing({ bank, ledger, now }, existing) {
  const { picks = [] } = ledger.load();
  // By the idea's own id, not usedLately(): a card on the same subject would hide it. The
  // day of slack covers a clock that disagrees with Notion's.
  const isRecorded = (card) => picks.some((p) => p.id === card.ideaId && Date.parse(p.at) >= Date.parse(card.createdAt) - DAY_MS);
  const ideas = existing.filter((card) => !isRecorded(card)).map((card) => bank.find((i) => i.id === card.ideaId)).filter(Boolean);
  for (const idea of ideas) ledger.record(idea, now());
}

/**
 * Every outside effect comes in through `deps` (see main), so tests can fake all of it.
 * One kit failing does not hold back the others, but it does fail the run.
 */
export async function runKits(deps, { dryRun, count, week, ideaId }) {
  const { bank, notion, ledger, hashtags, now, log, warn } = deps;
  const schema = await notion.schema();
  const missing = missingColumns(schema);
  if (missing.length && !dryRun) throw new Error(`the IG Pipeline database lacks these columns: ${missing.join(', ')}`);
  if (missing.length) warn(`  Warning: a real run would stop, Notion lacks these columns: ${missing.join(', ')}`);

  const prefix = kitPrefix(week);
  const existing = (await notion.cards(prefix)).map((page) => ({ ideaId: getTitle(page).slice(prefix.length), day: getDate(page, 'Publish Date'), createdAt: page.created_time }));
  if (!dryRun) recordMissing(deps, existing);

  const slots = slotsToFill(deps, { week, count, ideaId, existing, used: ledger.load() });
  if (!slots.length) return log(`Week of ${week}: the kits are already in Notion, nothing to do.`);
  log(`Week of ${week}: ${slots.map((s) => `${s.idea.id} (${s.day})`).join(', ')}`);

  const failed = [];
  let history = hashtags.load();
  for (const slot of slots) {
    const name = kitName(week, slot.idea.id);
    process.env.IG_COST_REF = name;
    log(`\n${name}: ${slot.idea.idea}`);
    try {
      const { entry, tags } = await makeKit(deps, { name, slot, history });
      if (dryRun) log(`\n[dry-run] This card would be created:\n\n${kitText(kitProperties(entry), kitBlocks(entry))}\n`);
      else await saveKit(deps, { entry, tags, idea: slot.idea, schema });
      history = [...history, { id: name, tags }];
    } catch (err) {
      warn(`  ${slot.idea.id} failed: ${err.message}`);
      failed.push(`${slot.idea.id} (${err.message.replace(/\s+/g, ' ')})`);
    }
  }
  if (failed.length) throw new Error(`${failed.length} of ${slots.length} kits failed: ${failed.join('; ')}`);
  return undefined;
}

function loadBank() {
  const { ideas } = JSON.parse(fs.readFileSync(BANK_PATH, 'utf8'));
  if (!Array.isArray(ideas) || !ideas.length) throw new Error('the idea bank is empty');
  return ideas;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const databaseId = process.env.NOTION_IG_DB_ID;
  for (const name of ['ANTHROPIC_API_KEY', 'NOTION_API_KEY', 'NOTION_IG_DB_ID']) {
    if (!process.env[name]) throw new Error(`${name} is missing from .env`);
  }
  const run = () => runKits({
    client: new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }),
    bank: loadBank(), planFile: path.join(igDataDir(), 'plan.json'), ledger: createLedger(),
    notion: {
      databaseId, request: notionRequest,
      schema: async () => (await notionRequest('GET', `/databases/${databaseId}`)).properties,
      cards: (prefix) => queryDatabase(databaseId, { property: 'Name', title: { starts_with: prefix } }),
    },
    hashtags: { load: () => loadHashtagHistory(), save: (entry) => saveHashtagHistory(entry) },
    now: () => new Date(), random: Math.random, log: console.log, warn: console.warn,
  }, options);
  if (options.dryRun) return run();
  // Without a plan, two runs at once would pick different ideas and fill the week twice.
  const { ran } = await withPublishLock(run, { file: path.join(igDataDir(), 'kits.lock') });
  if (!ran) console.log('Another kit run is active, nothing to do.');
  return undefined;
}

/** One line: n8n shows it in the alert email, and some errors quote a whole file. */
export const failureLine = (err) => `Failed: ${err.message.replace(/\s+/g, ' ')}`;

// Entrypoint guard: importing this module (tests) must not start a run.
const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`\n${failureLine(err)}`);
    process.exit(1);
  });
}
