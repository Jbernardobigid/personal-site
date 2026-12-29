/**
 * generate-carousel.mjs
 * Reads the latest blog post, runs the Phase 3.5 editorial filter (see
 * docs/carousel-reframe-playbook.md) to decide the post format — a reframe
 * carousel ("Não é sobre X. É sobre Y.") when the post qualifies, a single
 * image otherwise — picks templates, screenshots with Puppeteer, and writes
 * caption.txt alongside the output PNGs. The legacy educational carousel
 * shape is still reachable via --format carousel.
 *
 * Usage:
 *   node generate-carousel.mjs [post.html] [--format reframe|carousel|list|single]
 *   node generate-carousel.mjs --topic "..." --format list --photo-required
 *
 *   --format list       legacy carousel machinery in a shorter enumeration cut
 *                       (cover + one item per slide + cta) for list-shaped ideas
 *   --dry-run           asks Claude for everything and prints slides, caption, hashtags
 *                       and labels, but renders nothing and writes no post files
 *   --photo-required    hard-fails the build unless at least one slide lands on
 *                       a template with a {{PHOTO_URL}} slot — used by
 *                       photo-day.mjs, whose whole premise is the real photo
 *
 * The text is checked against sources before anything is rendered (ig-factcheck.mjs), and
 * the post's labels go to carousels/<id>/labels.json (ig-labels.mjs). An idea's own labels
 * arrive as JSON in the IG_IDEA_LABELS environment variable.
 */

import './load-env.mjs';
import Anthropic from '@anthropic-ai/sdk';
import { writeText, writeJson } from './claude-models.mjs';
import { writeCheckedPost } from './ig-factcheck.mjs';
import {
  PILLAR_BY_ID, CAPTION_SCHEMA, parseIdeaLabels, buildLabels, chooseHashtags, loadHashtagHistory,
  saveHashtagHistory, stripHashtags, captionCtaRule, slideCtaRule, captionWarnings,
} from './ig-labels.mjs';
import puppeteer from 'puppeteer-core';
import { promptDateBlock } from './prompt-date.mjs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHROME = process.env.CHROME_PATH || 'C:/Users/Jorge Bernardo/.cache/puppeteer/chrome/win64-148.0.7778.167/chrome-win64/chrome.exe';
const HTML_TEMPLATES_DIR = path.join(__dirname, 'templates', 'html');
const USAGE_PATH = path.join(__dirname, 'carousel-usage.json');
const POSTS_DIR = path.join(__dirname, 'blog', 'posts');

const SLIDE_W = 1080;
const SLIDE_H = 1080;

/* ── Content type → template file ──────────────────────────── */

const TEMPLATE_MAP = {
  // Reframe carousel types (Phase 3.5 — docs/carousel-reframe-playbook.md)
  reframe_cover:       'reframe_cover.html',
  reframe_beat:        'reframe_beat.html',
  reframe_beat_dark:   'reframe_beat_dark.html',
  reframe_cta:         'reframe_cta.html',
  // Carousel types (multi-slide)
  hook:                'hook.html',
  hook_light:          'hook_light.html',
  hook_photo:          'hook_photo.html',
  tip:                 'tip.html',
  tip_dark:            'tip_dark.html',
  tip_photo:           'tip_photo.html',
  numbered_tip:        'numbered_tip.html',
  guide:               'guide.html',
  list:                'list.html',
  checklist:           'checklist.html',
  checklist_dark:      'checklist_dark.html',
  numbered_checklist:  'numbered_checklist.html',
  myth_truth:          'myth_truth.html',
  qa:                  'qa.html',
  photo_reflection:    'photo_reflection.html',
  cta:                 'cta.html',
  // Single post types
  quote:               'quote.html',
  tags:                'tags.html',
  polaroid:            'polaroid.html',
  split_photo:         'split_photo.html',
  triptych:            'triptych.html',
  arch_photo:          'arch_photo.html',
  circle_photo:        'circle_photo.html',
  split_h:             'split_h.html',
  dual_photo:          'dual_photo.html',
  editorial_photo:     'editorial_photo.html',
  rotated_text:        'rotated_text.html',
  profile_quote:       'profile_quote.html',
};

const CAROUSEL_TYPES = new Set([
  'hook','hook_light','hook_photo','tip','tip_dark','tip_photo','numbered_tip','guide','list','checklist',
  'checklist_dark','numbered_checklist','myth_truth','qa','photo_reflection','cta',
  'reframe_cover','reframe_beat','reframe_beat_dark','reframe_cta',
]);

const SINGLE_TYPES = new Set([
  'quote','tags','polaroid','split_photo','triptych','arch_photo',
  'circle_photo','split_h','dual_photo','editorial_photo','rotated_text','profile_quote',
]);

const ITEM_TYPES = new Set([
  'list','checklist','numbered_tip','guide','checklist_dark','numbered_checklist','tags',
]);

// Which content types actually render a photo, derived from the templates on
// disk rather than hardcoded — the curated templates are the source of truth
// and a hardcoded list would silently drift the day one gains or loses its
// {{PHOTO_URL}} slot. Drives both the --photo-required prompt directive and
// the build-time guard, so the two can never disagree.
function photoCapableTypes() {
  return new Set(
    Object.entries(TEMPLATE_MAP)
      .filter(([, file]) => {
        const p = path.join(HTML_TEMPLATES_DIR, file);
        return fs.existsSync(p) && templateUsesPhoto(fs.readFileSync(p, 'utf8'));
      })
      .map(([type]) => type)
  );
}

// Fallback pool: ig-labels.mjs dips into it only when the tags written for the post are
// too few or repeat a recent set. The brand tags among them go on every post.
const BRAND_HASHTAGS = ['#DePretoPraPreto', '#JorgeBernardo'];
const PILLAR_HASHTAGS = {
  'black-identity':   ['#IdentidadeNegra', '#OrgulhoNegro', '#NegrosNaTech', '#RepresentatividadeImporta', '#BlackExcellence', '#JorgeBernardo'],
  'cycling':          ['#DePretoPraPreto', '#CiclismoNegro', '#TeamAfricaRising', '#CiclismoSP', '#BlackCycling', '#PedalaNegro'],
  'technology':       ['#Tecnologia', '#IA', '#SegurançaDeDados', '#PrivacidadeDeDados', '#GovernançaDeIA', '#TechBR', '#InovaçãoTech'],
  'entrepreneurship': ['#EmpreendedorismoNegro', '#FeiraPreta', '#EmpreendeContaCom', '#NegociosAfrobrasileiros', '#BlackBusiness', '#JorgeBernardo'],
  'fatherhood':       ['#Paternidade', '#PaiPresente', '#PaternidadeNegra', '#FamíliaECarreira', '#Legado'],
  'learning':         ['#Aprendizado', '#EducaçãoContinuada', '#MindsetDeCrescimento', '#NuncaPararDeAprender', '#Educação'],
  'career-growth':    ['#Carreira', '#CrescimentoProfissional', '#CarreiraAposOs40', '#Reinvenção', '#DesenvolvimentoDeCarreira', '#JorgeBernardo'],
};

/* ── Utilities ─────────────────────────────────────────────── */

function sanitizeEmDashes(text) {
  if (typeof text !== 'string') return text;
  return text.replace(/ — /g, ', ').replace(/— /g, ', ').replace(/ —/g, ',').replace(/—/g, ',');
}

function slugify(text) {
  return text
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .substring(0, 60);
}

function isoDate() {
  return new Date().toISOString().split('T')[0];
}

// Pull the YYYY-MM-DD prefix off a post filename so the carousel folder is
// keyed to the POST's date, not the (re-)build date. Stable id = idempotent
// re-runs (no date-shifted duplicate folders/Notion cards).
function dateFromFilename(name) {
  const m = /(\d{4}-\d{2}-\d{2})/.exec(name || '');
  return m ? m[1] : null;
}

function toFileUrl(absPath) {
  return 'file:///' + absPath.replace(/\\/g, '/').replace(/^\//, '');
}

function escapeHtml(str) {
  return (str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Recent-post history: retained on disk and summarized into the structure prompt
// so the generator actively varies format, length, and template mix over time.
const HISTORY_LIMIT = 8;         // posts kept in carousel-usage.json
const HISTORY_PROMPT_COUNT = 5;  // posts summarized into the Claude prompt
const EXTRACT_ATTEMPTS = 3;      // resamples allowed when Claude returns malformed JSON

function loadUsage() {
  if (!fs.existsSync(USAGE_PATH)) return { posts: [] };
  try {
    const data = JSON.parse(fs.readFileSync(USAGE_PATH, 'utf8'));
    // New schema: { posts: [{ date, title, format, slideCount, templates }] }.
    // Legacy schema only had a flat { recentTemplates } with no per-post format
    // or length, which can't be recovered — start the history fresh from there.
    return Array.isArray(data.posts) ? data : { posts: [] };
  } catch {
    return { posts: [] };
  }
}

function saveUsage(record) {
  const data = loadUsage();
  const updated = [...data.posts, record].slice(-HISTORY_LIMIT);
  const photos = record.photo
    ? [...photoLedger(data), record.photo].slice(-PHOTO_HISTORY_LIMIT)
    : photoLedger(data);
  fs.writeFileSync(USAGE_PATH, JSON.stringify({ lastRun: isoDate(), posts: updated, photos }, null, 2), 'utf8');
}

// Photo rotation memory, oldest → newest. Deliberately much longer than the
// 8-post history: with a daily cadence an 8-post window let Claude cycle the
// same ~12 FAST PICK hero frames, each one coming back right after it aged out
// (DSC00412 headlined 4 posts in 6 weeks). Ledgers written before this field
// existed are seeded from the per-post photo fields.
const PHOTO_HISTORY_LIMIT = 40;

function photoLedger(data) {
  if (Array.isArray(data.photos)) return data.photos;
  return (data.posts ?? []).map(p => p.photo).filter(Boolean);
}

// Human-readable recap of recent posts, most recent first, for the prompt.
function buildHistorySummary(posts, count = HISTORY_PROMPT_COUNT) {
  const recent = posts.slice(-count).reverse();
  if (recent.length === 0) return '(no recent posts on record — clean slate, choose freely)';
  return recent.map((p, i) => {
    const seq = (p.templates ?? []).join(' → ') || '(unknown)';
    const label = i === 0 ? 'Most recent' : `${i + 1} posts ago`;
    const photo = p.photo ? ` — photo ${p.photo}` : '';
    return `- ${label}: ${p.format}, ${p.slideCount} slide(s) [${seq}]${photo}`;
  }).join('\n');
}

// Distinct recently used photos, most recent first — shown to Claude as the
// do-not-pick list. The resolver enforces it; the prompt only steers.
function recentPhotoBasenames(ledger) {
  return [...new Set([...ledger].reverse())];
}

// The old anti-streak guard (force-alternating carousel/single) is gone: since
// Phase 3.5 the format is decided by the editorial filter — a post that fails
// the reframe tests must NOT be force-promoted into a carousel for variety's
// sake, and a run of qualifying posts is the strategy working, not a rut.
// Format overrides now come only from the explicit --format flag.

/* ── Photo inventory ───────────────────────────────────────── */

function loadInventory() {
  const invPath = path.join(__dirname, 'brand_assets', 'Fotos', 'INVENTORY.md');
  if (!fs.existsSync(invPath)) return '';
  return fs.readFileSync(invPath, 'utf8');
}

/* ── Photo resolver (inventory-aware, env override, random fallback) ── */

// The model may name any frame inside an inventory range, but ranges have
// gaps (culled frames). Substitute the numerically closest surviving frame
// of the same shoot — close frame numbers mean the same scene and look.
// The window keeps the substitute within the same look, not a neighboring one.
const NEAREST_FRAME_WINDOW = 20;

function splitFrameName(stem) {
  const m = stem.match(/^([A-Za-z0-9_]*?)(\d+)$/);
  return m ? { prefix: m[1], num: parseInt(m[2], 10) } : null;
}

// Burst shots a frame or two apart read as the same picture on the feed, so
// using a frame also spends its immediate neighbours.
const BURST_WINDOW = 2;

const stemOf = (f) => path.basename(f, path.extname(f));

// How recently a frame, or one of its burst neighbours, was used: its index in
// the ledger (higher = more recent), or -1 when it is fresh.
function frameRecency(file, ledger) {
  const self = splitFrameName(stemOf(file));
  let rank = -1;
  ledger.forEach((used, i) => {
    if (stemOf(used).toLowerCase() === stemOf(file).toLowerCase()) { rank = i; return; }
    const u = splitFrameName(stemOf(used));
    if (self && u && u.prefix === self.prefix && Math.abs(u.num - self.num) <= BURST_WINDOW) rank = i;
  });
  return rank;
}

// Pure choice over a file list, so it is testable without the photo folder.
// Keeps the scene Claude chose, but never hands back a recently used frame
// while a fresh one exists in that scene. When the whole scene is spent it
// takes the least recently used frame there, rather than jumping to a random
// photo from an unrelated shoot.
function pickPhoto(files, preferredStem, ledger) {
  const recency = new Map(files.map(f => [f, frameRecency(f, ledger)]));
  const exact = preferredStem
    ? files.find(f => stemOf(f).toLowerCase() === preferredStem.toLowerCase())
    : null;
  if (exact && recency.get(exact) === -1) return exact;

  const want = preferredStem ? splitFrameName(preferredStem) : null;
  if (want) {
    const scene = files
      .map(f => ({ f, got: splitFrameName(stemOf(f)) }))
      .filter(({ got }) => got && got.prefix === want.prefix && Math.abs(got.num - want.num) <= NEAREST_FRAME_WINDOW)
      .map(({ f, got }) => ({ f, dist: Math.abs(got.num - want.num), rank: recency.get(f) }))
      .sort((a, b) => a.rank - b.rank || a.dist - b.dist);
    if (scene.length > 0) return scene[0].f;
  }

  // No usable scene: random fresh frame, or the least recently used overall.
  const fresh = files.filter(f => recency.get(f) === -1);
  if (fresh.length > 0) return fresh[Math.floor(Math.random() * fresh.length)];
  return [...files].sort((a, b) => recency.get(a) - recency.get(b))[0] ?? null;
}

function resolvePhoto(preferredName, ledger = []) {
  const photoDir = path.join(__dirname, 'brand_assets', 'Fotos');
  if (!fs.existsSync(photoDir)) return null;

  // Resolve a name that may be a bare basename ("DSC00412") or full filename.
  const tryName = (raw) => {
    if (!raw || typeof raw !== 'string') return null;
    const basename = path.basename(raw.trim());
    const ext = path.extname(basename).toLowerCase();
    const safeExt = ['.jpg', '.jpeg', '.png', '.webp'].includes(ext) ? ext : '';
    const stem = path.basename(basename, ext).replace(/[^A-Za-z0-9_-]/g, '');
    const name = stem + safeExt;
    if (!name) return null;
    const direct = path.join(photoDir, name);
    if (fs.existsSync(direct)) return direct;
    const withJpg = path.join(photoDir, `${name}.jpg`);
    if (fs.existsSync(withJpg)) return withJpg;
    return null;
  };

  // 1. Explicit env override always wins — even over the recent-photo exclusion
  const envHit = tryName(process.env.JORGE_CAROUSEL_PHOTO);
  if (envHit) return envHit;

  // 2. Inventory-recommended photo (chosen by Claude from INVENTORY.md),
  // rotated in code: the prompt forbids repeats but Claude still gravitates
  // to the same hero frames — determinism over prompt self-correction.
  const stem = typeof preferredName === 'string'
    ? path.basename(preferredName.trim()).replace(/\.(jpg|jpeg|png|webp)$/i, '').replace(/[^A-Za-z0-9_-]/g, '')
    : '';
  const files = fs.readdirSync(photoDir).filter(f => /\.(jpg|jpeg|png)$/i.test(f));
  const picked = pickPhoto(files, stem, ledger);
  return picked ? path.join(photoDir, picked) : null;
}

/* ── Blog post reader ──────────────────────────────────────── */

function readLatestPost(explicitFile) {
  if (explicitFile) {
    const filePath = path.isAbsolute(explicitFile)
      ? explicitFile
      : path.join(__dirname, explicitFile);
    const html = fs.readFileSync(filePath, 'utf8');
    return {
      title: (html.match(/<title>([^<]+)<\/title>/) ?? [])[1]?.replace(' — Jorge Bernardo', '') ?? 'Post',
      excerpt: (html.match(/<meta name="description" content="([^"]+)"/) ?? [])[1] ?? '',
      pillarId: (html.match(/data-pillar="([^"]+)"/) ?? [])[1] ?? 'cycling',
      plainText: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      sourceDate: dateFromFilename(path.basename(filePath)),
    };
  }

  const metaPath = path.join(__dirname, 'post-meta.json');
  if (fs.existsSync(metaPath)) {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const slug = slugify(meta.title);
    const htmlFile = fs.readdirSync(POSTS_DIR)
      .filter(f => f.endsWith('.html') && f.includes(slug))
      .sort().pop();
    const plainText = htmlFile
      ? fs.readFileSync(path.join(POSTS_DIR, htmlFile), 'utf8').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
      : meta.excerpt;
    return { ...meta, plainText, sourceDate: dateFromFilename(htmlFile) };
  }

  const htmlFiles = fs.readdirSync(POSTS_DIR).filter(f => f.endsWith('.html')).sort().reverse();
  if (htmlFiles.length === 0) throw new Error('No blog posts found in blog/posts/');

  const latest = htmlFiles[0];
  const html = fs.readFileSync(path.join(POSTS_DIR, latest), 'utf8');
  return {
    title: (html.match(/<title>([^<]+)<\/title>/) ?? [])[1]?.replace(' — Jorge Bernardo', '') ?? 'Post',
    excerpt: (html.match(/<meta name="description" content="([^"]+)"/) ?? [])[1] ?? '',
    pillarId: (html.match(/data-pillar="([^"]+)"/) ?? [])[1] ?? 'cycling',
    plainText: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
    sourceDate: dateFromFilename(latest),
  };
}

/* ── Claude: decide format + extract content ──────────────── */

// factNotes and closingRule come from the Instagram build. linkedin-media.mjs passes neither
// and must keep getting the prompt it always got.
async function extractPostStructure(client, post, { hasBlogPost = true, inventoryText = '', historySummary = '', recentPhotos = [], forcedFormat = null, photoRequired = false, factNotes = '', closingRule = null } = {}) {
  const contentBlock = post.excerpt
    ? `BLOG POST:\nTitle: ${post.title}\nExcerpt: ${post.excerpt}\nContent: ${post.plainText.substring(0, 3000)}`
    : `TOPIC IDEA:\n${post.title}`;

  // Optional explicit format override (--format reframe|carousel|list|single).
  // When set, the model still extracts the content but is told which shape to
  // produce, instead of deciding on its own. "carousel" (the legacy educational
  // shape) is ONLY reachable through this flag since the Phase 3.5 redesign.
  // "list" is the same legacy machinery in a shorter, punchier cut for
  // enumeration ideas ("as 4 estações do ciclista") — see photo-day.mjs.
  const formatDirective = forcedFormat === 'reframe'
    ? '\n\nFORMAT OVERRIDE (mandatory): You MUST return "format": "reframe" — skip the editorial filter and build the reframe carousel from the strongest available angle.'
    : forcedFormat === 'carousel'
    ? '\n\nFORMAT OVERRIDE (mandatory): You MUST return "format": "carousel" (LEGACY shape) with 6-8 slides: first slide one of hook / hook_light / hook_photo (vary it against the recent posts listed above), last slide cta, middle slides from the LEGACY types (tip, numbered_tip, guide, list, checklist, checklist_dark, numbered_checklist, myth_truth, qa, photo_reflection). Lead the data points with myth_truth / numbered_tip / qa slides, and give cited numbers and quotes their own slides.'
    : forcedFormat === 'list'
    ? `\n\nFORMAT OVERRIDE (mandatory): You MUST return "format": "carousel" with 5-7 slides, in the ENUMERATION cut — this topic is a list, and the swipe IS the joke's timing. Do NOT lecture.
- Slide 1: contentType "hook" OR "hook_light" OR "hook_photo" — the premise as a cover (headline max 8 words). body = "" or one short setup line. Choose a DIFFERENT one from whatever the most recent post in "RECENT POSTS" opened with; for a humour enumeration "hook_light" usually lands best.
- Middle slides (3-5): ONE list item per slide, in escalating order — the funniest or most cutting item LAST. headline = the item itself (max 45 chars), body = the twist or "" when the item lands alone. Never bundle several items onto one slide. Set "label" on each of these to its position, zero-padded ("01", "02", "03"…) so the swipe reads as a countdown — NEVER leave it as the default "Dica", this is not advice.
- Middle-slide contentType MUST alternate across the beat family so no two consecutive slides share a ground: "tip" (cream card), "tip_dark" (deep blue field), "tip_photo" (the real photograph, full-bleed). Use "tip_photo" for at least one beat — ideally the one whose line lands hardest against a real image of me riding.
- Exactly ONE middle slide may instead be "photo_reflection" or "numbered_checklist" for a longer visual break.
- Last: contentType "cta" — a short share ask (e.g. "Marca quem faz isso.") + a short save ask.
Enumeration copy rules: first or second person, present tense, max ~12 words per line. NO statistics, NO explaining the joke, NO lecture register.`
    : forcedFormat === 'single'
    ? '\n\nFORMAT OVERRIDE (mandatory): You MUST return "format": "single" with exactly 1 slide, using one SINGLE content type.'
    : '';

  // --photo-required (photo-day.mjs): the post exists to show a real photograph,
  // so at least one slide must land on a type that has a {{PHOTO_URL}} slot.
  // Applies to EVERY shape, not just single: the four reframe templates are
  // 100% typographic and only 3 of the 12 legacy carousel types carry a photo,
  // so without this a multi-slide photo day would silently render no photo at
  // all — the same failure the "quote" single type caused. Enforced again at
  // build time in main(); the directive is the polite half of the contract.
  const photoCapable = [...photoCapableTypes()];
  const photoDirective = photoRequired
    ? `\n\nPHOTO REQUIRED (mandatory): This post exists to show a real photograph. ONLY these content types render one: ${photoCapable.join(', ')}. A "single" post's one slide MUST be one of them (NEVER "quote" — it renders no photo at all). A multi-slide post MUST include at least one of them; "photo_reflection" fits any sequence, including a reframe carousel.`
    : '';

  const legacyCta = hasBlogPost
    ? '- LEGACY carousel only: first slide must be one of hook / hook_light / hook_photo (vary the variant post to post), last must be cta (headline = "Leia o post completo", body = "Link na bio ↗")'
    : `- LEGACY carousel only: first slide must be one of hook / hook_light / hook_photo (vary the variant post to post), last must be cta${closingRule ? '' : ' (headline = "Salva pra não perder", body = "E compartilha com quem precisa ver")'}. This post is NOT a blog post, so NEVER write "Link na bio" or "Leia o post" anywhere in the slides.`;
  const closing = closingRule
    ? `\n${closingRule}\n- Never invent a detail about Jorge himself (a ride, a result, a time, a place, something he owns). If the topic does not say it, leave it out`
    : '';

  const prompt = `You are the social media editor for Jorge Bernardo — Black Brazilian cyclist, entrepreneur, and data security professional behind the DePretoPraPreto brand.

${promptDateBlock()}

${contentBlock}${factNotes}${formatDirective}${photoDirective}

STEP 1 — EDITORIAL FILTER (decides the format; see docs/carousel-reframe-playbook.md):
A post earns a REFRAME CAROUSEL only if it passes ALL THREE tests:
1. Flip test — its core idea states cleanly as "Não é sobre X. É sobre Y." where X is the mundane/painful surface framing and Y affirms the reader's identity or dignity. If the flip has to be forced, it fails.
2. Recognition test — the target follower sees their OWN lived experience in it ("se você já viveu isso, sabe"), not a topic they're learning about. Third-person analysis fails.
3. Screenshot test — it contains at least one line someone would screenshot or DM to a friend. If every line is informational, it fails.
If ANY test fails → return "format": "single" (one slide carrying the post's sharpest idea). Heavy critique/statistics posts belong on the blog, not forced into a carousel.

REFRAME CAROUSEL structure (6-8 slides), when it qualifies:
- Slide 1: contentType "reframe_cover" — headline = the X half ("Não é sobre …", max 8 words). body = "" — or the Y line ("É sobre …") ONLY if the flip lands harder stated together.
- Middle slides (4-6): ONE reframe beat per slide, escalating outer → inner (the fact of life → what it costs → who you become). Alternate contentType "reframe_beat" and "reframe_beat_dark" — never the same one twice in a row. You MAY use ONE "photo_reflection" slide mid-sequence for visual variety.
- Second-to-last: contentType "quote" — the recognition line, "Se você já viveu isso, sabe." register. Make it the single most screenshot-able sentence of the whole post — ONE sentence, max 20 words.
- Last: contentType "reframe_cta" — headline = a short share ask (e.g. "Envia pra quem precisa ler isso."), body = a short save ask (e.g. "E salva pra reler quando precisar.").
Reframe copy rules: 1-2 lines per slide, max ~16 words, second person, present tense. NO statistics, NO citations, NO lecture register, NO "Link na bio" anywhere in the slides — the carousel's job is saves and shares.

RECENT POSTS (most recent first) — vary templates, photos, and rhythm so the feed never looks repetitive (the FORMAT is decided by the filter above, not by variety):
${historySummary}

SINGLE content types (use for 1 slide):
quote: A single powerful statement or quote
polaroid: Personal reflection with photo, intimate tone
split_photo: Strong photo with headline overlaid on it
triptych: Bold statement with rich visual support
arch_photo: Editorial photo layout, headline + supporting text
circle_photo: Clean portrait with headline below
split_h: Horizontal editorial — photo left, text right
dual_photo: Dramatic two-photo layout, headline crossing the seam
editorial_photo: Photo top half, structured text + CTA below
rotated_text: Typography-forward, experimental layout
profile_quote: Personal brand moment, circular photo + reflection
tags: Keyword/concept cloud — headline + 6 short concept tags (uses items array)

LEGACY carousel content types (ONLY when a FORMAT OVERRIDE demands "carousel"):
hook | hook_light | hook_photo (slide 1, always — pick exactly ONE) · tip · tip_dark · tip_photo · numbered_tip · guide · list · checklist · checklist_dark · numbered_checklist · myth_truth · qa · photo_reflection · cta (last slide, always)
(tip / tip_dark / tip_photo are the same headline+body beat on three different grounds — cream card, deep blue field, full-bleed photograph. Alternate them rather than repeating one.)
(hook / hook_light / hook_photo are the same cover on those same three grounds — deep blue field, cream card, full-bleed photograph. Slide 1 is the ONLY thing most people ever see, so CHECK "RECENT POSTS" ABOVE AND DO NOT REUSE THE HOOK VARIANT THE LAST POST OPENED WITH. Pick the ground that suits this topic: hook_photo when a real photograph carries the premise, hook_light for warmer/personal or humorous premises, hook for sharper or more serious ones.)

Return JSON: { "format": "reframe" | "carousel" | "single", "photo": "<filename>", "slides": [ ... ] }

PHOTO SELECTION:
Choose ONE photo for this post from the inventory below and return its exact filename in the top-level "photo" field (extension optional, e.g. "DSC00412" or "DSC00412.jpg").
- Cycling / endurance / sport topics, use the DSC cycling-action shots.
- Identity / lifestyle / technology / entrepreneurship / career topics, use the 7B7A Madrid editorial shots.
- Community / family / event / culture topics, use the 20221203 event portraits.
- Activism / resistance themes, use the yellow fist-raised frames.
- You may pick ANY frame number inside a listed range (e.g. "7B7A0110" from the range 7B7A0097–0132) — the "hero frames" are quality anchors, NOT the only choices. Vary your picks so the feed never settles on the same few images.
- The FAST PICK frames are the most used ones. Prefer a less obvious frame from the same range.
- NEVER pick a photo from this recently-used list, nor a frame within ${BURST_WINDOW} numbers of one (burst shots look identical on the feed):
${recentPhotos.length ? recentPhotos.join(', ') : '(none on record)'}

PHOTO INVENTORY:
${inventoryText || '(inventory unavailable — return "photo": "")'}

Each slide object:
- slideNum (1-based)
- contentType (from the lists above)
- headline: short, punchy (max 55 chars, Brazilian Portuguese)
- body: supporting text (max 110 chars, Portuguese) — use empty string when not needed
- label: OPTIONAL eyebrow override (max 12 chars, e.g. "01") — only the "tip" type reads it; omit it to keep that template's curated default
- items: array of 3-6 short strings — for list/checklist/numbered_tip/guide/checklist_dark/numbered_checklist/tags types; empty array otherwise
- steps: array of 3-5 strings — for guide type only; empty array otherwise
- myth: string (max 70 chars) — for myth_truth only; null otherwise
- truth: string (max 70 chars) — for myth_truth only; null otherwise
- question: string (max 70 chars) — for qa only; null otherwise
- answer: string (max 110 chars) — for qa only; null otherwise

RULES:
- Write ALL text in Brazilian Portuguese
- Keep text SHORT — Instagram is scanned, not read
${legacyCta}${closing}
- LEGACY carousel only: do not repeat the same contentType more than twice
- For tags: items should be 6 short keyword phrases (2-4 words each)
- Return ONLY valid JSON, no markdown fences, no explanation
- Do NOT use brand names like "afterALL" or "AfterALL" in slide text — refer to it as "a marca" instead
- Factual accuracy is non-negotiable: if the topic references real people, races, or events, use ONLY the specific facts (names, dates, results, numbers) already given in the topic text${factNotes ? ' or the SOURCES' : ''} above. NEVER add a specific detail that isn't explicitly there, even if it sounds plausible — when in doubt, stay general instead of inventing a fact`;

  // Sampling occasionally returns JSON with an unescaped quote inside a
  // Portuguese string ("a corrente "frouxa"" and friends), which threw straight
  // out of JSON.parse and killed the whole run — that is what silently cost the
  // 2026-08-13 photo day. A resample almost always comes back clean, so try
  // again with the parser error fed back before giving up, and put the raw text
  // in the final message so the next failure is diagnosable from the n8n log.
  let lastErr = null;
  let lastRaw = '';
  let lastContent = null;
  for (let attempt = 1; attempt <= EXTRACT_ATTEMPTS; attempt++) {
    const messages = [{ role: 'user', content: prompt }];
    if (attempt > 1) {
      // Echo the full previous reply (thinking blocks included), not just its text:
      // the writer model expects its thinking blocks passed back unchanged.
      messages.push({ role: 'assistant', content: lastContent });
      messages.push({
        role: 'user',
        content: `That response was not valid JSON — JSON.parse failed with: ${lastErr.message}\n\nReturn the SAME post, corrected, as strictly valid JSON. Escape every double quote inside a string value as \\", and return only the JSON object with no markdown fences or commentary.`,
      });
    }

    const { res, text } = await writeText(client, { label: 'carousel content', effort: 'high', messages });
    lastContent = res.content;
    lastRaw = text.trim();
    const start = lastRaw.indexOf('{');
    const end = lastRaw.lastIndexOf('}');
    if (start === -1 || end === -1) {
      lastErr = new Error('Claude did not return valid JSON (no object found)');
      console.log(`  [warn] extract attempt ${attempt}/${EXTRACT_ATTEMPTS}: ${lastErr.message}`);
      continue;
    }

    try {
      const parsed = JSON.parse(lastRaw.slice(start, end + 1));
      if (!parsed.format || !Array.isArray(parsed.slides)) throw new Error('Unexpected JSON structure from Claude');
      if (attempt > 1) console.log(`  Recovered malformed JSON on attempt ${attempt}`);
      return { ...parsed, photo: typeof parsed.photo === 'string' ? parsed.photo : '' };
    } catch (err) {
      lastErr = err;
      console.log(`  [warn] extract attempt ${attempt}/${EXTRACT_ATTEMPTS}: ${err.message}`);
    }
  }

  throw new Error(`Claude returned unusable JSON after ${EXTRACT_ATTEMPTS} attempts: ${lastErr.message}\n--- last raw response ---\n${lastRaw.slice(0, 1200)}`);
}

/* ── Claude: generate caption ──────────────────────────────── */

/**
 * The caption plus what the post opens with, what it asks for and hashtags for its subject
 * ({ caption, hook, cta, hashtags }, see CAPTION_SCHEMA).
 * @param {string[][]} [options.recentTags]  hashtag sets of the last posts, to steer away from
 */
async function generateCaption(client, post, format, { hasBlogPost = true, objective = null, cover = '', recentTags = [], factNotes = '' } = {}) {
  const formatHint = format === 'single'
    ? 'This is a single image post.'
    : 'This is a carousel (swipe) post.';
  const reframeRule = format === 'reframe'
    ? '- Open by restating the post\'s reframe ("Não é sobre X. É sobre Y.") in first person, in Jorge\'s own words\n'
    : '';

  // The old 400-token cap would now be eaten by thinking; a 280-400 char caption at
  // medium effort fits easily in 8000.
  const reply = await writeJson(client, {
    label: 'carousel caption',
    schema: CAPTION_SCHEMA,
    effort: 'medium',
    max_tokens: 8000,
    messages: [{
      role: 'user',
      content: `Write an Instagram caption in Brazilian Portuguese for this post by Jorge Bernardo.
${formatHint}

${promptDateBlock()}

${post.excerpt ? `Post title: ${post.title}\nPost excerpt: ${post.excerpt}` : `Topic: ${post.title}`}
Cover slide: ${cover}${factNotes}

Jorge's voice:
- First person, but do NOT open with "Aprendi", "Acredito que", "Na minha experiência" or a variation of them: too many past captions start that way
- Conversational but substantive — like a smart friend writing, not a LinkedIn post
- Personal tone, broader insight. Tell a personal experience only if the topic gives it
- Short paragraphs (2-3 sentences max)

Rules:
- 280-400 characters (not counting hashtags)
- Start with a hook — a question or bold statement (NOT a broad generic claim)
${reframeRule}${captionCtaRule({ objective, hasBlogPost, blogCta: hasBlogPost ? pickCrossChannelCta() : '' })}
- Do NOT include hashtags in the caption text, they go in "hashtags": what this post is actually about, nothing generic. Recent posts used these sets, do not repeat one:
${recentTags.map((tags) => `  ${tags.join(' ')}`).join('\n') || '  (none on record)'}

NEVER use:
- Em dash (—) anywhere. Use a comma or split into two sentences instead.
- Transition fillers: "Além disso", "Portanto", "Vale ressaltar", "Em suma", "Nesse contexto", "No entanto"
- Openers like "O fato é que", "É fundamental que", "É importante destacar"
- LinkedIn-style motivational phrases
- Brand names like "afterALL" or "AfterALL" — refer to it as "a marca" instead

Factual accuracy is non-negotiable: if the topic references real people, races, or events, use ONLY the specific facts already given above. NEVER add a specific detail (name, date, result, number) that isn't explicitly there, even if it sounds plausible — when in doubt, stay general instead of inventing a fact. The same goes for Jorge himself: never invent a ride, a result, a time, a place or something he owns.`,
    }],
  });
  return { ...reply, caption: stripHashtags(sanitizeEmDashes(reply.caption.trim())) };
}

/* ── Content injection ─────────────────────────────────────── */

function buildItemsHtml(items, contentType) {
  if (contentType === 'tags') {
    return (items ?? []).map(item => {
      const clean = item.replace(/^\s*\d+[\.\)]\s*/, '');
      return `<div class="item"><span class="item-text">${escapeHtml(clean)}</span></div>`;
    }).join('\n');
  }
  const numbered = ['numbered_tip', 'guide', 'numbered_checklist'].includes(contentType);
  const checkmark = ['checklist', 'checklist_dark'].includes(contentType);
  return (items ?? []).map((item, i) => {
    const clean = item.replace(/^\s*\d+[\.\)]\s*/, '');
    const prefix = numbered ? `${i + 1}.` : (checkmark ? '✓' : '•');
    return `<div class="item"><span class="item-prefix">${prefix}</span><span class="item-text">${escapeHtml(clean)}</span></div>`;
  }).join('\n');
}

// Cross-channel CTA funnel: the newsletter and podcast are both blog-sourced
// but, unlike the blog itself, never get promoted in-feed — only "Link na bio"
// ever appears. Rotate the blog-linked caption's closing line across all three
// funnels (never stacked in one caption) so newsletter/podcast get feed
// visibility too. Blog stays the majority weight since it's the direct source
// of most posts; newsletter/podcast are the added funnels.
const CROSS_CHANNEL_CTAS = [
  { weight: 5, instruction: 'End the caption body with "Link na bio ↗" on its own line' },
  { weight: 2, instruction: 'End the caption body with a line inviting the reader to subscribe to the weekly newsletter "A Interseção" (it\'s blog-sourced), e.g. "Toda semana eu escrevo sobre isso na newsletter. Link na bio ↗" — do NOT also mention reading the post' },
  { weight: 2, instruction: 'End the caption body with a line inviting the reader to listen to the podcast episode on this subject (audio version of the blog), e.g. "Tem episódio novo do podcast sobre isso. Link na bio ↗" — do NOT also mention reading the post' },
];

function pickCrossChannelCta() {
  const total = CROSS_CHANNEL_CTAS.reduce((s, c) => s + c.weight, 0);
  let r = Math.random() * total;
  for (const c of CROSS_CHANNEL_CTAS) {
    r -= c.weight;
    if (r <= 0) return c.instruction;
  }
  return CROSS_CHANNEL_CTAS[0].instruction;
}

// Blog-referencing CTA labels baked into some templates (not {{placeholders}}),
// swapped to engagement labels when the post is standalone (not from the blog).
const STANDALONE_CTA_SWAPS = [
  [/Link na bio ↗/g, 'Salva esse post ↗'],
  [/Leia o post completo/g, 'Salva esse post'],
  [/Leia o post ↗/g, 'Salva esse post ↗'],
];

// Not every template has a photo slot — the reframe set and most legacy text
// slides are type-on-gradient by design. The resolver still picks a photo for
// every run, so without this check a run can select an image, record it as
// "used" (burning it out of the rotation) and never put it on a canvas.
function templateUsesPhoto(templateHtml) {
  return /\{\{PHOTO_URL\}\}/.test(templateHtml);
}

// Eyebrow label baked into a template, now overridable per slide via {{LABEL}}.
// "Dica" is right for a legacy educational carousel and wrong for an
// enumeration beat — a humor punchline framed as advice kills the joke — so the
// list cut passes its own label ("01", "02"…) and everything else keeps the
// curated default, rendering byte-identical to before.
const TEMPLATE_DEFAULT_LABELS = {
  tip: 'Dica',
  tip_dark: 'Dica',
  tip_photo: 'Dica',
};

function injectContent(templateHtml, slide, photoAbsPath, hasBlogPost = true, { slideNum = 1, slideTotal = 1, format = 'carousel' } = {}) {
  const contentType = slide.contentType;
  const headline  = sanitizeEmDashes(slide.headline);
  const body      = sanitizeEmDashes(slide.body);
  const items     = (slide.items ?? []).map(sanitizeEmDashes);
  const steps     = (slide.steps ?? []).map(sanitizeEmDashes);
  const myth      = sanitizeEmDashes(slide.myth);
  const truth     = sanitizeEmDashes(slide.truth);
  const question  = sanitizeEmDashes(slide.question);
  const answer    = sanitizeEmDashes(slide.answer);
  let html = templateHtml;

  html = html.replace(/\{\{HEADLINE\}\}/g, escapeHtml(headline ?? ''));
  html = html.replace(/\{\{BODY\}\}/g, escapeHtml(body ?? ''));
  html = html.replace(/\{\{MYTH\}\}/g, escapeHtml(myth ?? ''));
  html = html.replace(/\{\{TRUTH\}\}/g, escapeHtml(truth ?? ''));
  html = html.replace(/\{\{QUESTION\}\}/g, escapeHtml(question ?? ''));
  html = html.replace(/\{\{ANSWER\}\}/g, escapeHtml(answer ?? ''));
  const label = sanitizeEmDashes(slide.label);
  html = html.replace(/\{\{LABEL\}\}/g, escapeHtml(label || TEMPLATE_DEFAULT_LABELS[contentType] || ''));
  html = html.replace(/\{\{SLIDE_NUM\}\}/g, String(slideNum).padStart(2, '0'));
  html = html.replace(/\{\{SLIDE_TOTAL\}\}/g, String(slideTotal).padStart(2, '0'));

  if (ITEM_TYPES.has(contentType)) {
    const useItems = contentType === 'guide' ? (steps ?? []) : (items ?? []);
    html = html.replace(/\{\{ITEMS_HTML\}\}/g, buildItemsHtml(useItems, contentType));
  }

  if (photoAbsPath) {
    html = html.replace(/\{\{PHOTO_URL\}\}/g, toFileUrl(photoAbsPath));
  }

  // Standalone posts must not reference the blog/bio anywhere, including
  // hardcoded button labels in the templates. Reframe carousels ban blog CTAs
  // in the slides too (blog-linked or not) — their job is saves/shares, and
  // the bio link lives in the caption instead.
  if (!hasBlogPost || format === 'reframe') {
    for (const [pattern, replacement] of STANDALONE_CTA_SWAPS) {
      html = html.replace(pattern, replacement);
    }
  }

  return html;
}

/* ── Puppeteer screenshots ─────────────────────────────────── */

async function screenshotSlides(slideHtmlPaths, outDir) {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--allow-file-access-from-files'],
  });

  const page = await browser.newPage();
  await page.setViewport({ width: SLIDE_W, height: SLIDE_H });

  const pngs = [];
  for (let i = 0; i < slideHtmlPaths.length; i++) {
    await page.goto(toFileUrl(slideHtmlPaths[i]), { waitUntil: 'networkidle0', timeout: 15000 });
    await new Promise(r => setTimeout(r, 400));
    const filename = `slide-0${i + 1}.png`;
    const outPath = path.join(outDir, filename);
    await page.screenshot({ path: outPath, clip: { x: 0, y: 0, width: SLIDE_W, height: SLIDE_H } });
    pngs.push(outPath);
    console.log(`  Saved: ${filename}`);
  }

  await browser.close();
  return pngs;
}

/* ── Main ──────────────────────────────────────────────────── */

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY not set. Add it to .env');

  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  const args = process.argv.slice(2);
  const topicIdx = args.indexOf('--topic');
  const pillarIdx = args.indexOf('--pillar');
  const formatIdx = args.indexOf('--format');
  const topicArg  = topicIdx  !== -1 ? args[topicIdx  + 1] : null;
  const pillarArg = pillarIdx !== -1 ? args[pillarIdx + 1] : null;
  const formatArg = formatIdx !== -1 ? args[formatIdx + 1] : null;
  const explicitFormat = ['reframe', 'carousel', 'list', 'single'].includes(formatArg) ? formatArg : null;
  // Guarantees the finished post actually renders a real photo — for callers
  // where that IS the point of the post (photo-day.mjs). Enforced below, after
  // Claude picks the content types.
  const photoRequired = args.includes('--photo-required');
  const dryRun = args.includes('--dry-run');

  // Whether the post links back to the blog ("Link na bio" CTA) or is standalone.
  // Defaults: --topic runs are standalone; reading a blog file is blog-linked.
  // Override either way with --blog or --standalone (--no-blog alias).
  const forceStandalone = args.includes('--standalone') || args.includes('--no-blog');
  const forceBlog = args.includes('--blog');

  let post;
  let hasBlogPost;
  if (topicArg) {
    const pillarId = pillarArg && PILLAR_HASHTAGS[pillarArg] ? pillarArg : 'cycling';
    post = { title: topicArg, excerpt: '', pillarId, plainText: topicArg };
    hasBlogPost = forceBlog;                            // ad-hoc topic: standalone unless --blog
    console.log(`Topic:  ${topicArg}`);
    console.log(`Pillar: ${pillarId}`);
  } else {
    const fileArg = args.find(a => a.endsWith('.html'));
    console.log('Reading blog post...');
    post = readLatestPost(fileArg);
    hasBlogPost = forceBlog ? true : !forceStandalone;  // blog file: blog-linked unless --standalone
    console.log(`  Title: ${post.title}`);
    console.log(`  Pillar: ${post.pillarId}`);
  }
  const idea = parseIdeaLabels(process.env.IG_IDEA_LABELS);
  const ideaPillarId = Object.keys(PILLAR_BY_ID).find((id) => PILLAR_BY_ID[id] === idea.labels.pillar);
  if (ideaPillarId) post = { ...post, pillarId: ideaPillarId };
  const { objective } = idea.labels;
  if (idea.given) console.log(`  Idea labels: ${JSON.stringify(idea.labels)}`);
  console.log(`  Source: ${hasBlogPost ? 'blog post (Link na bio CTA)' : 'standalone (no bio link)'}`);

  const date = post.sourceDate || isoDate();
  const slug = slugify(post.title);
  const postId = `${date}-${slug}`;
  process.env.IG_COST_REF ??= postId;   // read by ig-cost-log.mjs

  console.log('Deciding format and extracting content with Claude...');
  const inventoryText = loadInventory();
  const usage = loadUsage();
  const historySummary = buildHistorySummary(usage.posts);
  const ledger = photoLedger(usage);
  const recentPhotos = recentPhotoBasenames(ledger);
  // Only the explicit --format flag forces a shape; otherwise the editorial
  // filter in the prompt decides reframe vs single.
  const forcedFormat = explicitFormat;
  console.log('  Recent history (avoiding repeats):');
  console.log(historySummary.split('\n').map(l => `    ${l}`).join('\n'));
  if (recentPhotos.length) console.log(`  Excluded photos (recently used): ${recentPhotos.join(', ')}`);
  if (forcedFormat) console.log(`  Format override: ${forcedFormat} (--format flag)`);
  const tagHistory = loadHashtagHistory();
  const checked = await writeCheckedPost({
    client,
    idea: post.excerpt ? `${post.title}\n${post.excerpt}\n${post.plainText.substring(0, 3000)}` : post.title,
    ideaSources: idea.labels.sources,
    writeSlides: (factNotes) => extractPostStructure(client, post, {
      hasBlogPost, inventoryText, historySummary, recentPhotos, forcedFormat, photoRequired,
      factNotes, closingRule: slideCtaRule({ objective, hasBlogPost }),
    }),
    writeCaption: (draft, factNotes) => generateCaption(client, post, draft.format, {
      hasBlogPost, objective, cover: draft.slides[0]?.headline ?? '',
      recentTags: tagHistory.slice(-5).map((h) => h.tags), factNotes,
    }),
  });
  const { format, slides, photo } = checked.slides;
  console.log(`  Format: ${format} | Slides: ${slides.length}`);
  console.log(`  Types: ${slides.map(s => s.contentType).join(', ')}`);

  const photoPath = resolvePhoto(photo, ledger);
  if (photoPath) console.log(`  Photo: ${path.basename(photoPath)}${photo ? ` (recommended: ${photo})` : ' (fallback)'}`);
  else console.warn('  Warning: No photos found in brand_assets/Fotos/');

  // --photo-required is a hard contract, not a hint: fail before touching the
  // output folder so a rejected build never deletes the previous good slides
  // (the cleanup below wipes slide-*.png for this same date+slug) and never
  // reaches the Notion queue. The prompt asks; this enforces.
  if (photoRequired) {
    const photoCapable = photoCapableTypes();
    const rendering = slides.filter(s => photoCapable.has(s.contentType));
    if (rendering.length === 0) {
      throw new Error(`--photo-required: no slide would render a photo. Claude returned only `
        + `[${[...new Set(slides.map(s => s.contentType))].join(', ')}]; photo-capable types are `
        + `[${[...photoCapable].join(', ')}].`);
    }
    if (!photoPath) {
      throw new Error('--photo-required: no photo could be resolved from brand_assets/Fotos/ — '
        + 'the slides would render a broken image. Check the folder exists on this machine.');
    }
    console.log(`  Photo slides: ${rendering.length}/${slides.length} (${rendering.map(s => s.contentType).join(', ')})`);
  }

  const pool = PILLAR_HASHTAGS[post.pillarId] ?? PILLAR_HASHTAGS['cycling'];
  const ownBrand = pool.filter((tag) => BRAND_HASHTAGS.includes(tag));
  const { caption: captionBody, hook, cta } = checked.caption;
  const hashtags = chooseHashtags({
    id: postId, proposed: checked.caption.hashtags, pool,
    brand: ownBrand.length ? ownBrand : ['#JorgeBernardo'], history: tagHistory,
  });
  const fullCaption = `${captionBody}\n\n${hashtags.join(' ')}`;
  const labelsFor = (photoRendered) => buildLabels({
    idea, pillarId: topicArg ? pillarArg : post.pillarId, hasBlogPost, photoRendered, hook, cta,
    cover: slides[0]?.headline ?? '', caption: captionBody, sources: checked.sources,
    personalClaims: checked.personalClaims, warnings: [...checked.warnings, ...captionWarnings(captionBody)],
  });

  if (dryRun) {
    const willShowPhoto = Boolean(photoPath) && slides.some((s) => photoCapableTypes().has(s.contentType));
    console.log(`\n[dry-run] Would render carousels/${postId}/ with:\n${JSON.stringify(slides, null, 2)}`);
    console.log(`\ncaption:\n${fullCaption}\n\nlabels.json: ${JSON.stringify(labelsFor(willShowPhoto), null, 2)}`);
    return;
  }

  const outDir = path.join(__dirname, 'carousels', postId);
  fs.mkdirSync(outDir, { recursive: true });

  // Clear stale slides from a previous run of the same post, so switching to a
  // shorter format (e.g. 7-slide carousel → 1-slide single) never leaves
  // orphaned slide-NN.png files behind.
  for (const f of fs.readdirSync(outDir)) {
    if (/^slide-\d+\.(png|html)$/i.test(f)) {
      try { fs.unlinkSync(path.join(outDir, f)); } catch (_) {}
    }
  }

  // Write and screenshot slides
  const slideHtmlPaths = [];
  const usedTypes = [];
  const photoSlots = [];

  for (const [i, slide] of slides.entries()) {
    const templateFile = TEMPLATE_MAP[slide.contentType];
    if (!templateFile) throw new Error(`Unknown contentType: "${slide.contentType}"`);

    const templatePath = path.join(HTML_TEMPLATES_DIR, templateFile);
    if (!fs.existsSync(templatePath)) {
      throw new Error(`Template not found: ${templateFile}. Run: node agent-templates.mjs`);
    }

    const templateHtml = fs.readFileSync(templatePath, 'utf8');
    if (templateUsesPhoto(templateHtml)) photoSlots.push(slide.contentType);
    const injected = injectContent(templateHtml, slide, photoPath, hasBlogPost, { slideNum: i + 1, slideTotal: slides.length, format });
    const slidePath = path.join(outDir, `slide-0${i + 1}.html`);
    fs.writeFileSync(slidePath, injected, 'utf8');
    slideHtmlPaths.push(slidePath);
    usedTypes.push(slide.contentType);
  }

  // A photo only counts as "used" once a template with a slot actually renders
  // it. Recording an unrendered pick would exclude that frame from the next
  // HISTORY_LIMIT posts for nothing.
  const photoRendered = Boolean(photoPath) && photoSlots.length > 0;
  const renderedPhoto = photoRendered ? path.basename(photoPath) : null;

  if (photoPath && photoSlots.length === 0) {
    console.warn(`  ⚠ Photo ${path.basename(photoPath)} was selected but DISCARDED — none of these templates `
      + `(${[...new Set(usedTypes)].join(', ')}) has a {{PHOTO_URL}} slot. This post is 100% typographic.`);
  }
  if (!photoPath && photoSlots.length > 0) {
    console.warn(`  ⚠ Templates ${[...new Set(photoSlots)].join(', ')} expect a photo but none resolved — `
      + `slides will render a broken image. Check brand_assets/Fotos/ exists on this machine.`);
  }

  console.log('Screenshotting...');
  const pngs = await screenshotSlides(slideHtmlPaths, outDir);

  // Clean up HTML files
  for (const f of slideHtmlPaths) {
    try { fs.unlinkSync(f); } catch (_) {}
  }

  // Write caption.txt into output folder AND project root for easy access
  const captionTxt = [
    `POST FORMAT: ${format.toUpperCase()} (${slides.length} slide${slides.length > 1 ? 's' : ''})`,
    `DATE: ${date}`,
    `PILLAR: ${post.pillarId}`,
    `FROM BLOG: ${hasBlogPost ? 'yes' : 'no'}`,
    `PHOTO: ${renderedPhoto ?? 'none (no template in this post has a photo slot)'}`,
    '',
    '─────────────────────────────────',
    fullCaption,
    '─────────────────────────────────',
    '',
    `SLIDES: ${pngs.map(p => path.basename(p)).join(', ')}`,
  ].join('\n');

  fs.writeFileSync(path.join(outDir, 'caption.txt'), captionTxt, 'utf8');
  fs.writeFileSync(path.join(outDir, 'labels.json'), JSON.stringify(labelsFor(photoRendered), null, 2), 'utf8');
  fs.writeFileSync(path.join(__dirname, 'post-caption.txt'), captionTxt, 'utf8');

  // Keep carousel-meta.json for backward compatibility
  fs.writeFileSync(
    path.join(__dirname, 'carousel-meta.json'),
    JSON.stringify({ date, slug, format, pillar: post.pillarId, fromBlog: hasBlogPost, photo: renderedPhoto, caption: fullCaption, hashtags, contentTypes: usedTypes, slides: pngs.map(p => p.replace(/\\/g, '/')) }, null, 2),
    'utf8'
  );

  saveUsage({ date, title: post.title, format, slideCount: slides.length, templates: usedTypes, photo: renderedPhoto });
  saveHashtagHistory({ id: postId, tags: hashtags });

  console.log(`\nDone! ${slides.length} slide${slides.length > 1 ? 's' : ''} → carousels/${date}-${slug}/`);
  console.log('Caption → post-caption.txt (also inside the output folder)');
}

// Only run when invoked directly. Importing this module used to fire main() —
// the same trap generate-video.mjs carries — which makes the extractor
// impossible to test without doing a full paid build.
export { extractPostStructure, generateCaption, pickPhoto, photoLedger, injectContent, screenshotSlides, TEMPLATE_MAP };

const isDirectRun = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch(err => {
    console.error(`\nFailed: ${err.message}`);
    process.exit(1);
  });
}
