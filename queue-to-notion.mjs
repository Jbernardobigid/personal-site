/**
 * queue-to-notion.mjs
 * Bridges the carousel build pipeline to the Notion approval queue.
 * For each carousel in carousels/ not yet queued: stages media into social/,
 * commits + pushes (so Vercel serves the public URLs Instagram requires),
 * and creates an IG Pipeline card in Notion with Status=Draft.
 *
 * Idempotent via ig-queue-state.json — pre-existing carousels are seeded as
 * skipped on first run so only NEW builds get queued.
 *
 * The labels in carousels/<id>/labels.json go to the card's properties, and what Jorge
 * should look at before approving goes to Notes.
 *
 * Usage:  node queue-to-notion.mjs            (run by n8n after the build step)
 *         node queue-to-notion.mjs --seed-only (mark all current carousels handled)
 *         node queue-to-notion.mjs --dry-run   (reads Notion and prints the cards, changes nothing)
 */

import './load-env.mjs';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import { cmdStage, readCaption } from './post-to-instagram.mjs';
import { notionRequest, queryDatabase, createPage, prop } from './notion-api.mjs';
import { PILLAR_BY_ID } from './ig-labels.mjs';
import { REAL_ELEMENTS_FIELD } from './ig-real-elements.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CAROUSELS_DIR = path.join(__dirname, 'carousels');
const STATE_PATH = path.join(__dirname, 'ig-queue-state.json');
const SITE_URL = (process.env.SITE_URL || '').replace(/\/$/, '');

function readState() {
  if (!fs.existsSync(STATE_PATH)) return { handled: [] };
  return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
}

function writeState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf8');
}

function listCarousels() {
  if (!fs.existsSync(CAROUSELS_DIR)) return [];
  return fs.readdirSync(CAROUSELS_DIR)
    .filter((d) => fs.statSync(path.join(CAROUSELS_DIR, d)).isDirectory())
    .sort();
}

/* ── the carousel folder ───────────────────────────────────── */

/** Pillar and series from the caption header: all that carousels built before labels.json have. */
function labelsFromHeader(raw) {
  const pillar = /PILLAR:\s*([\w-]+)/i.exec(raw);
  const fromBlog = /FROM BLOG:\s*(\w+)/i.exec(raw);
  return {
    pillar: PILLAR_BY_ID[pillar?.[1].toLowerCase()] ?? null,
    // Standalone (non-blog) posts are always cycling-pillar there (photo-day +
    // cycling-topics.mjs standalone Reels) — mirrors prepare-video.mjs's
    // Series: cycling ? 'Cycling' : 'Blog-derived' convention.
    series: fromBlog?.[1].toLowerCase() === 'no' ? 'Cycling' : 'Blog-derived',
  };
}

function readLabels(dir, header) {
  const file = path.join(dir, 'labels.json');
  if (!fs.existsSync(file)) return labelsFromHeader(header);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`labels.json is unreadable (${err.message})`);
  }
}

export function readCarousel(dir) {
  const pngs = fs.readdirSync(dir).filter((f) => f.endsWith('.png')).sort();
  if (!pngs.length) throw new Error('no PNG slides in the folder');
  const caption = readCaption(dir);
  const header = fs.readFileSync(path.join(dir, 'caption.txt'), 'utf8');
  const format = /POST FORMAT:\s*(\w+)/i.exec(header);
  return {
    type: format?.[1].toUpperCase() === 'SINGLE' ? 'Single' : 'Carousel',
    caption, pngs, labels: readLabels(dir, header),
  };
}

/* ── the card ──────────────────────────────────────────────── */

const SELECTS = {
  Pillar: 'pillar', Series: 'series', Objective: 'objective', Origin: 'origin', Hook: 'hook',
  CTA: 'cta', 'Asset Source': 'assetSource', 'Label Check': 'labelCheck',
};
const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();

/** labels.json -> Notion properties. A label nobody could fill in is left blank. */
export function labelProperties(labels) {
  const selects = Object.entries(SELECTS)
    .filter(([, key]) => labels[key])
    .map(([name, key]) => [name, prop.select(labels[key])]);
  const { topic, people, sources, realElements } = labels;
  return {
    ...Object.fromEntries(selects),
    ...(topic ? { Topic: prop.richText(topic) } : {}),
    ...(people?.length ? { People: prop.multiSelect(people) } : {}),
    ...(realElements?.length ? { [REAL_ELEMENTS_FIELD]: prop.multiSelect(realElements) } : {}),
    // Read back by ig-checks.mjs: one source per line, "claim | url".
    ...(sources?.length ? { Sources: prop.longText(sources.map((s) => `${oneLine(s.claim)} | ${s.url}`).join('\n')) } : {}),
  };
}

/**
 * Notion refuses the whole card when one property does not exist, so labels the database
 * has no matching column for are dropped and reported instead.
 * @param {Record<string, { type: string }>} schema  the database's `properties`
 */
export function knownProperties(properties, schema) {
  const checked = Object.entries(properties).map(([name, value]) => {
    const [wanted] = Object.keys(value);
    const actual = schema[name]?.type;
    const problem = !actual ? 'does not exist' : actual !== wanted ? `is ${actual}, not ${wanted}` : null;
    return { name, value, problem };
  });
  return {
    properties: Object.fromEntries(checked.filter((c) => !c.problem).map((c) => [c.name, c.value])),
    skipped: checked.filter((c) => c.problem).map((c) => `${c.name} (${c.problem})`),
  };
}

function notesFor({ pngs, labels }) {
  const { warnings = [], personalClaims = [] } = labels;
  const bullets = (title, lines) => (lines.length ? [`${title}\n${lines.map((l) => `- ${l}`).join('\n')}`] : []);
  return [
    `${pngs.length} slide${pngs.length > 1 ? 's' : ''}. Para aprovar, mude o Status para "Approved For Publishing".`,
    ...bullets('Atenção:', warnings),
    ...bullets('Afirmações pessoais, confirme antes de aprovar:', personalClaims),
  ].join('\n\n');
}

export function cardProperties(id, post, siteUrl) {
  const firstUrl = `${siteUrl}/social/${id}/${post.pngs[0]}`;
  const date = /^(\d{4}-\d{2}-\d{2})/.exec(id);
  return {
    Name: prop.title(id),
    Status: prop.select('Draft'),
    Type: prop.select(post.type),
    // longText, not richText: richText cuts at 2000 characters, Instagram allows 2200,
    // and the card's caption is what gets published.
    Caption: prop.longText(post.caption),
    'Media URL': prop.url(firstUrl),
    Preview: prop.files([firstUrl]),
    Notes: prop.longText(notesFor(post)),
    ...(date ? { 'Publish Date': prop.date(date[1]) } : {}),
  };
}

/* ── staging ───────────────────────────────────────────────── */

function git(args) {
  return execSync(`git -C "${__dirname}" ${args}`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

async function isQueued(dbId, id) {
  const results = await queryDatabase(dbId, {
    property: 'Name',
    title: { equals: id },
  });
  return results.length > 0;
}

// Publish the staged media so the preview/IG URLs go live on Vercel
function stage(id) {
  cmdStage(path.join(CAROUSELS_DIR, id));
  git(`add "social/${id}"`);
  if (git(`status --porcelain -- "social/${id}"`)) {
    git(`commit -m "chore: stage IG media ${id}" -- "social/${id}"`);
  }
  // Asked separately from the commit: the last run may have committed and then failed to
  // push, and a card whose media is not online cannot be published.
  if (git('rev-list --count "@{upstream}..HEAD"') === '0') return;
  git('push');
  console.log('Pushed social/ — Vercel will deploy the media URLs (~1 min).');
}

/* ── the queue ─────────────────────────────────────────────── */

// Property values as Jorge will read them, for --dry-run.
const readable = (value) => {
  const [content] = Object.values(value);
  if (!Array.isArray(content)) return content?.name ?? content?.start ?? content;
  return content.map((c) => c.text?.content ?? c.external?.url ?? c.name).join('');
};

/** Queues each carousel. One failure does not hold back the others, but it does fail the run. */
export async function queuePending(ids, {
  carouselsDir = CAROUSELS_DIR, siteUrl = SITE_URL, dryRun = false,
  readSchema, alreadyQueued, stage, createCard, markHandled, log = console.log, warn = console.warn,
}) {
  const schema = await readSchema();
  const failed = [];
  for (const id of ids) {
    try {
      if (await alreadyQueued(id)) {
        log(`${id} already in Notion — marking handled.`);
      } else {
        const post = readCarousel(path.join(carouselsDir, id));
        const { properties: labels, skipped } = knownProperties(labelProperties(post.labels), schema);
        if (skipped.length) warn(`  Warning: labels not written, fix these properties in Notion: ${skipped.join(', ')}`);
        const card = { ...cardProperties(id, post, siteUrl), ...labels };
        if (dryRun) {
          const shown = Object.fromEntries(Object.entries(card).map(([name, value]) => [name, readable(value)]));
          log(`[dry-run] Would stage, push and create this card:\n${JSON.stringify(shown, null, 2)}`);
          continue;
        }
        log(`Queueing ${id}...`);
        await stage(id);
        await createCard(card);
        log(`Notion card created (Draft): ${id}`);
      }
      if (!dryRun) markHandled(id);
    } catch (err) {
      failed.push(`${id} (${err.message})`);
    }
  }
  if (failed.length) throw new Error(`${failed.length} of ${ids.length} not queued: ${failed.join('; ')}`);
}

async function main() {
  const seedOnly = process.argv.includes('--seed-only');
  const dbId = process.env.NOTION_IG_DB_ID;
  if (!dbId) throw new Error('NOTION_IG_DB_ID is missing from .env');

  const state = readState();
  const carousels = listCarousels();
  const pending = carousels.filter((id) => !state.handled.includes(id));

  if (seedOnly) {
    writeState({ ...state, handled: [...new Set([...state.handled, ...carousels])] });
    console.log(`Seeded ${pending.length} pre-existing carousel(s) as handled — only new builds will be queued.`);
    return;
  }

  if (pending.length === 0) {
    console.log('Nothing new to queue.');
    return;
  }

  await queuePending(pending, {
    dryRun: process.argv.includes('--dry-run'),
    readSchema: async () => (await notionRequest('GET', `/databases/${dbId}`)).properties,
    alreadyQueued: (id) => isQueued(dbId, id),
    stage,
    createCard: (properties) => createPage(dbId, properties),
    markHandled: (id) => {
      const current = readState();
      writeState({ ...current, handled: [...current.handled, id] });
    },
  });
}

// Entrypoint guard: importing this module (tests) must not touch git or Notion.
const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`\nFailed: ${err.message}`);
    process.exit(1);
  });
}
