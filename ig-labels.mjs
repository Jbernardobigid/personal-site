/**
 * ig-labels.mjs
 * What an Instagram post is about and what it is for, in the exact words of the Notion
 * "IG Pipeline" options, plus the two things that depend on it: the hashtags and the call
 * to action. generate-carousel.mjs writes the result to carousels/<id>/labels.json and
 * queue-to-notion.mjs copies it to the card.
 *
 * Why it exists: photo day used to stamp every post "Cycling", captions carried the same
 * block of hashtags, and most ended on the same "Salva esse post". Results could not be
 * compared by subject or goal because no post said what its subject or goal was.
 *
 * One rule throughout: a label that is missing or not on the list is null. A blank field
 * is visible and gets filled in; a guessed one is not noticed.
 */

import fs from 'fs';
import path from 'path';
import { igDataDir } from './ig-data-dir.mjs';
import { extrasLive } from './ig-extras.mjs';
import { photoElements } from './ig-real-elements.mjs';

export const OPTIONS = {
  pillar: ['Cycling', 'Black Identity', 'Technology', 'Entrepreneurship', 'Fatherhood', 'Learning', 'Career After 40'],
  objective: ['Discovery', 'Authority', 'Conversion'],
  hook: ['Question', 'Number', 'Scene', 'Contrast', 'Statement', 'Joke'],
  cta: ['Question', 'Save', 'Share', 'Link', 'Comment keyword', 'None'],
};

/** Pillar ids used by the blog and the --pillar flag -> Notion option. */
export const PILLAR_BY_ID = {
  'black-identity': 'Black Identity',
  cycling: 'Cycling',
  technology: 'Technology',
  entrepreneurship: 'Entrepreneurship',
  fatherhood: 'Fatherhood',
  learning: 'Learning',
  'career-growth': 'Career After 40',
};

const oneOf = (options, value) => (options.includes(value) ? value : null);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const cleanText = (v) => (typeof v === 'string' ? v.trim() : '');
const list = (v) => (Array.isArray(v) ? v : []);
// Same substitution generate-carousel.mjs applies to the slides.
const noEmDash = (text) => text.replace(/\s*—\s*/g, ', ');
const fold = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/* ── the idea's own labels (IG_IDEA_LABELS) ────────────────── */

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Reads the JSON photo-day.mjs passes in IG_IDEA_LABELS. Older ideas lack some or all of
 * the fields. `given` says whether labels were passed at all, even if empty.
 */
export function parseIdeaLabels(raw) {
  const given = Boolean(cleanText(raw));
  let data = {};
  let warnings = [];
  if (given) {
    try { data = JSON.parse(raw); } catch { data = null; }
    if (!isObject(data)) {
      data = {};
      warnings = ['Os rótulos da ideia vieram ilegíveis e foram ignorados.'];
    }
  }
  const labels = {
    pillar: oneOf(OPTIONS.pillar, data.pillar),
    objective: oneOf(OPTIONS.objective, data.objective),
    topic: typeof data.topic === 'string' && SLUG.test(data.topic) ? data.topic : null,
    people: [...new Set(list(data.people).map(cleanText).filter(Boolean))],
    sources: list(data.sources)
      .map((s) => ({ claim: cleanText(s?.claim), url: cleanText(s?.url) }))
      .filter((s) => s.claim && /^https?:\/\/\S+$/i.test(s.url)),
  };
  return { given, labels, warnings };
}

/* ── labels.json ───────────────────────────────────────────── */

const FIELD_NAMES = { pillar: 'Pillar', objective: 'Objective', hook: 'Hook', cta: 'CTA', topic: 'Topic' };

/**
 * @param {object} post
 * @param {ReturnType<typeof parseIdeaLabels>} post.idea
 * @param {string|null} post.pillarId  the blog post's pillar, or --pillar. Ignored when an
 *   idea came with labels: photo-day.mjs passes a fixed --pillar, which is how every post
 *   ended up as "Cycling".
 * @param {string} post.cover    headline of slide 1
 * @param {string} post.caption  without the hashtags
 * @param {boolean} [post.extras]  whether to say what is real in the post (ig-extras.mjs)
 */
export function buildLabels({
  idea, pillarId = null, hasBlogPost, photoRendered, hook, cta, cover = '', caption = '',
  sources = [], personalClaims = [], warnings = [], extras = extrasLive(),
}) {
  const { labels } = idea;
  const asks = (text) => text.includes('?');
  const built = {
    pillar: idea.given ? labels.pillar : PILLAR_BY_ID[pillarId] ?? null,
    // Same convention as prepare-video.mjs: whatever does not come from the blog is "Cycling".
    series: hasBlogPost ? 'Blog-derived' : 'Cycling',
    objective: labels.objective,
    origin: 'Pipeline',
    hook: hook === 'Question' && !asks(cover) ? null : oneOf(OPTIONS.hook, hook),
    cta: cta === 'Question' && !asks(caption) ? null : oneOf(OPTIONS.cta, cta),
    // The library in brand_assets/Fotos only holds real photographs.
    assetSource: photoRendered ? 'Real photo' : 'Text only',
    topic: labels.topic,
    people: labels.people,
    sources: sources.map(({ claim, url }) => ({ claim: noEmDash(claim), url })),
    labelCheck: 'Suggested',
    ...(extras ? { realElements: photoElements({ photoRendered, people: labels.people, hook }) } : {}),
  };
  const missing = Object.keys(FIELD_NAMES).filter((k) => !built[k]).map((k) => FIELD_NAMES[k]);
  return {
    ...built,
    // Two extras next to the contract's fields: queue-to-notion.mjs puts both in Notes.
    personalClaims: personalClaims.map(noEmDash),
    warnings: [
      ...idea.warnings, ...warnings,
      ...(missing.length ? [`Sem rótulo: ${missing.join(', ')}.`] : []),
    ].map(noEmDash),
  };
}

/* ── hashtags ──────────────────────────────────────────────── */

const MIN_TAGS = 3;
const MAX_TAGS = 5;        // what the Instagram app accepts since December 2025; the API still takes more
const RECENT_SETS = 5;      // a new set must differ from each of these
const HISTORY_LIMIT = 30;
// Letters, digits and underscore, at least one letter: Instagram does not link the rest.
const TAG = /^#(?=[\p{L}\p{N}_]*\p{L})[\p{L}\p{N}_]{3,40}$/u;

const tagKey = (tag) => fold(tag);
const setKey = (tags) => tags.map(tagKey).sort().join(' ');
const uniqueTags = (tags) => tags.filter((t, i) => tags.findIndex((o) => tagKey(o) === tagKey(t)) === i);

function validTags(raw) {
  const tags = list(raw).map(cleanText).filter(Boolean).map((t) => (t.startsWith('#') ? t : `#${t}`));
  return uniqueTags(tags.filter((t) => TAG.test(t)));
}

/** Pillar tags not in `tags`, the ones used longest ago first. */
function leastRecent(pool, history, tags) {
  const lastUse = (tag) => history.findLastIndex((h) => h.tags.some((x) => tagKey(x) === tagKey(tag)));
  return uniqueTags(pool)
    .filter((t) => !tags.some((x) => tagKey(x) === tagKey(t)))
    .map((tag) => ({ tag, last: lastUse(tag) }))
    .sort((a, b) => a.last - b.last)
    .map(({ tag }) => tag);
}

/**
 * 3 to 5 hashtags: the writer's tags for this subject plus the brand tags. Tags from the
 * pillar only fill a gap or break a tie with a recent post.
 * @param {{ id: string, proposed: unknown, pool: string[], brand: string[], history: {id: string, tags: string[]}[] }} input
 */
export function chooseHashtags({ id, proposed, pool, brand, history }) {
  const others = history.filter((h) => h.id !== id);
  const spare = pool.filter((t) => !brand.some((b) => tagKey(b) === tagKey(t)));
  const room = MAX_TAGS - brand.length;
  const chosen = validTags(proposed).filter((t) => !brand.some((b) => tagKey(b) === tagKey(t))).slice(0, room);
  const short = Math.max(0, MIN_TAGS - brand.length - chosen.length);
  const subject = [...chosen, ...leastRecent(spare, others, chosen).slice(0, short)];

  const extra = leastRecent(spare, others, subject);
  const variants = [
    subject,
    ...(subject.length < room ? extra.map((t) => [...subject, t]) : []),
    ...[...subject.keys()].reverse().flatMap((i) => extra.map((t) => subject.with(i, t))),   // the last tag goes first
  ];
  const recent = new Set(others.slice(-RECENT_SETS).map((h) => setKey(h.tags)));
  const fresh = variants.find((tags) => !recent.has(setKey([...tags, ...brand])));
  if (!fresh) throw new Error('no hashtag set differs from the recent posts: add tags to this pillar in generate-carousel.mjs');
  return [...fresh, ...brand];
}

export const hashtagHistoryPath = () => path.join(igDataDir(), 'hashtag-history.json');

/** Sets used by past posts, oldest first. Unreadable history costs variety, not the build. */
export function loadHashtagHistory(file = hashtagHistoryPath(), warn = (m) => console.warn(m)) {
  if (!fs.existsSync(file)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(data)) throw new Error('not a list');
    return data.filter((h) => typeof h?.id === 'string' && Array.isArray(h.tags));
  } catch (err) {
    warn(`  Warning: hashtag history unreadable, starting a new one (${err.message})`);
    return [];
  }
}

export function saveHashtagHistory({ id, tags }, file = hashtagHistoryPath()) {
  const others = loadHashtagHistory(file).filter((h) => h.id !== id);
  const next = [...others, { id, tags, at: new Date().toISOString() }].slice(-HISTORY_LIMIT);
  fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8');
}

/** Caption text without hashtags: trailing tag lines go, a tag inside a sentence keeps its word. */
export function stripHashtags(caption) {
  return caption.split('\n')
    .filter((line) => !/^\s*(?:#[\p{L}\p{N}_]+\s*)+$/u.test(line))
    .join('\n')
    .replace(/#(?=[\p{L}\p{N}_])/gu, '')
    .trim();
}

/* ── calls to action ───────────────────────────────────────── */

const BANNED_ASKS = 'NEVER write "Salva esse post", "Salva pra não perder", "Compartilha com quem precisa ver isso" or any other ask that would fit any post.';
const ASK = {
  question: '"Question": one question about the reader\'s own experience with this exact subject, answerable in one line, not rhetorical',
  save: '"Save": a concrete reason to come back, saying what for and when (level of detail expected: "Guarda pra conferir a pressão antes do próximo pedal na chuva.")',
  share: '"Share": name exactly who should receive this and why (level of detail expected: "Manda pra quem ainda jura que selim macio resolve.")',
  newsletter: '"Link": one line on what this reader gets from the weekly newsletter "A Interseção", ending with "Link na bio"',
  none: '"None": end on the strongest line, with no ask',
};
const ASKS_FOR = {
  Discovery: ['share', 'none'],
  Authority: ['question', 'save', 'none'],
  Conversion: ['newsletter', 'none'],
};
const ANY_ASK = ['question', 'save', 'share', 'none'];
const GOAL = {
  Discovery: 'Goal of this post: reach people who do not follow Jorge yet.',
  Authority: 'Goal of this post: conversation and lasting value for the people who follow him.',
  Conversion: 'Goal of this post: turn readers into subscribers.',
};
const optionList = (keys) => keys.map((k) => `  - ${ASK[k]}`).join('\n');

/**
 * How the caption ends. `blogCta` is the line generate-carousel.mjs picks for posts that
 * link back to the blog; those always point to the bio.
 */
export function captionCtaRule({ objective = null, hasBlogPost, blogCta = '' }) {
  if (hasBlogPost) return `- ${blogCta}. Label it "Link".\n- ${BANNED_ASKS}`;
  const keys = ASKS_FOR[objective] ?? ANY_ASK;
  const noBio = keys.includes('newsletter') ? '' : ' Do NOT write "Link na bio".';
  return `- ${GOAL[objective] ?? 'End in the way that suits this subject.'} End the caption with ONE of these, and only if it adds something:
${optionList(keys)}
- ${BANNED_ASKS}
- This post is NOT a blog post: do not mention reading a post.${noBio}`;
}

/** The last slide of a carousel (cta and reframe_cta). Instagram slides never send people to the bio. */
export function slideCtaRule({ objective = null, hasBlogPost }) {
  const keys = (ASKS_FOR[objective] ?? ANY_ASK).filter((k) => k !== 'newsletter');
  const legacy = hasBlogPost ? ' (a LEGACY "cta" slide keeps the wording given above)' : '';
  return `- CLOSING SLIDE, "cta" or "reframe_cta"${legacy}: this replaces the example wording above. Make ONE of these, headline plus an optional short body, about this exact subject:
${optionList(keys)}
- ${BANNED_ASKS}`;
}

const OVERUSED_OPENING = /^\W*(?:na minha experiencia|aprendi|acredito que)\b/;
const GENERIC_ASK = /compartilha com quem precisa|salva (?:esse|este) post\W*$|salva pra (?:nao perder|depois)\W*$/m;

/** Things the prompt forbids and the model may still do. For Jorge, not a reason to fail. */
export function captionWarnings(caption) {
  const text = fold(caption);
  return [
    ...(OVERUSED_OPENING.test(text) ? ['A legenda abre com uma frase muito repetida no perfil.'] : []),
    ...(GENERIC_ASK.test(text) ? ['A legenda termina com um pedido genérico de salvar ou compartilhar.'] : []),
  ];
}

/* ── the caption call ──────────────────────────────────────── */

/** One call returns the caption and its labels. No "Comment keyword": it only works when
    reply-to-comments.mjs knows the word, which the writer cannot check. */
export const CAPTION_SCHEMA = {
  type: 'object',
  properties: {
    caption: { type: 'string', description: 'The caption, without hashtags' },
    hook: { type: 'string', enum: OPTIONS.hook, description: 'What kind of opening the cover slide is' },
    cta: { type: 'string', enum: OPTIONS.cta.filter((c) => c !== 'Comment keyword'), description: 'What the caption asks for at the end' },
    hashtags: { type: 'array', items: { type: 'string' }, description: '3 to 5 hashtags for the exact subject of this post' },
  },
  required: ['caption', 'hook', 'cta', 'hashtags'],
  additionalProperties: false,
};
