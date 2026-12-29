/**
 * ig-kit-card.mjs
 * A Reel kit as a card in the Notion "IG Pipeline": fields for the pipeline, page body
 * for Jorge, who reads it on his phone while filming. Also the way back: matchKit() finds
 * the kit behind a Reel he posted himself, so the sync job does not make a second card.
 *
 * Pure functions, except createKitCard(). The card has no Media URL because there is no
 * video yet; approved like that, publish-approved.mjs sends it to "Needs Edit".
 */

import { prop, getRichText, getSelect } from './notion-api.mjs';
import { labelProperties, knownProperties } from './queue-to-notion.mjs';
import { stripHashtags } from './ig-labels.mjs';
import { slugKey } from './topic-rotation.mjs';
import { HOOK_SECONDS } from './ig-kit-writer.mjs';
import { REAL_ELEMENTS_FIELD } from './ig-real-elements.mjs';

/* ── fields ────────────────────────────────────────────────── */

export const kitPrefix = (week) => `kit-${week}-`;
export const kitName = (week, ideaId) => `${kitPrefix(week)}${ideaId}`;

const NOTES = 'Kit de Reel: abra o card, escolha o gancho e poste pelo celular. Algumas horas depois o card se completa sozinho. Não precisa aprovar.';

/**
 * @param {object} entry
 * @param {string} entry.name
 * @param {string} entry.day      YYYY-MM-DD
 * @param {object} entry.kit      from ig-kit-writer.mjs
 * @param {string} entry.caption  the kit's caption plus its hashtags
 * @param {object} entry.labels   from buildLabels(), with the kit's origin and asset source
 */
export function kitProperties({ name, day, kit, caption, labels }) {
  return {
    Name: prop.title(name),
    Status: prop.select('Draft'),
    Type: prop.select('Reel'),
    Caption: prop.longText(caption),
    'First Comment': prop.longText(kit.firstComment),
    'Publish Date': prop.date(day),
    Notes: prop.richText(NOTES),
    ...labelProperties(labels),
  };
}

const COLUMNS = {
  Name: 'title', Status: 'select', Type: 'select', Origin: 'select', Caption: 'rich_text',
  'First Comment': 'rich_text', 'Publish Date': 'date', Notes: 'rich_text',
};

/** Columns a kit cannot do without that the database lacks. Labels are optional. */
export const missingColumns = (schema) => Object.entries(COLUMNS)
  .filter(([name, type]) => schema[name]?.type !== type)
  .map(([name, type]) => `${name} (${type})`);

/* ── page body ─────────────────────────────────────────────── */

const plain = (content) => ({ type: 'text', text: { content } });
const bold = (content) => ({ ...plain(content), annotations: { bold: true } });
const block = (type, parts, extra = {}) => ({ object: 'block', type, [type]: { rich_text: parts, ...extra } });
const heading = (title) => block('heading_2', [plain(title)]);
const paragraph = (...parts) => block('paragraph', parts);
const bullet = (...parts) => block('bulleted_list_item', parts);

const longDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('pt-BR', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });

function hookBlocks({ hooks, recommended, recommendedWhy }) {
  const best = recommended - 1;
  const line = ({ words, seen }, note = '') => bullet(bold(words), plain(`${note}\nCena: ${seen}`));
  return [
    line(hooks[best], ` (recomendado: ${recommendedWhy})`),
    ...hooks.filter((_, i) => i !== best).map((hook) => line(hook)),
  ];
}

const shotBlock = ({ what, camera, essential }) => block('to_do',
  [bold(essential ? 'Essencial. ' : 'Opcional. '), plain(`${what}\nCelular ${camera}.`)], { checked: false });

const SOUND = { original: 'Som original. ', trending: 'Precisa de áudio em alta. ' };
// Handing the video to the pipeline is not offered: Notion's free plan stops at 5 MB a file.
const HOW_TO_POST = [
  'Poste pelo celular, com a legenda (Caption) e o primeiro comentário (First Comment) deste card.',
  'Mude pouco a legenda: é por ela que o card reconhece o post e recebe o link e os resultados.',
];

const CHECK_ELEMENTS = `Se o vídeo saiu diferente do planejado, corrija o campo ${REAL_ELEMENTS_FIELD}: ele diz o que aparece no post.`;

/** What Jorge sees when he opens the card, in the order he works. */
export function kitBlocks({ day, kit, labels }) {
  const confirm = [...labels.warnings, ...labels.personalClaims.map((c) => `Afirmação sobre você, confirme: ${c}`)];
  return [
    paragraph(bold(`${kit.seconds} segundos. `), plain(`Previsto para ${longDay(day)}.`)),
    ...(confirm.length ? [heading('Confira antes de postar'), ...confirm.map((line) => bullet(plain(line)))] : []),
    heading('Gancho: escolha um'),
    ...hookBlocks(kit),
    heading('Texto na tela'),
    bullet(bold(`0 a ${HOOK_SECONDS} s: `), plain('o gancho que você escolheu')),
    ...kit.texts.map(({ from, to, words }) => bullet(bold(`${from} a ${to} s: `), plain(words))),
    heading('Cenas para gravar'),
    ...kit.shots.map(shotBlock),
    heading('Som'),
    paragraph(bold(SOUND[kit.sound.kind]), plain(kit.sound.why)),
    heading('Como postar'),
    ...[...HOW_TO_POST, ...(labels.realElements ? [CHECK_ELEMENTS] : [])].map((line) => bullet(plain(line))),
  ];
}

/* ── the card as text, for --dry-run ───────────────────────── */

const MARKS = { heading_2: '\n## ', bulleted_list_item: '- ', to_do: '[ ] ', paragraph: '' };
const contentOf = (value) => {
  const [content] = Object.values(value);
  if (!Array.isArray(content)) return content.name ?? content.start;
  return content.map((x) => x.text?.content ?? x.name).join('');
};
const LONG_FIELDS = ['Caption', 'First Comment', 'Sources'];

export function kitText(properties, blocks) {
  const { Name, ...fields } = properties;
  const short = Object.entries(fields).filter(([name]) => !LONG_FIELDS.includes(name));
  return [
    `# ${contentOf(Name)}`,
    ...blocks.map((b) => `${MARKS[b.type]}${contentOf(b[b.type]).replace(/\n/g, '\n    ')}`),
    ...LONG_FIELDS.filter((name) => fields[name]).map((name) => `\n## ${name}\n${contentOf(fields[name])}`),
    `\n## Outros campos\n${short.map(([name, value]) => `${name}: ${contentOf(value)}`).join('\n')}`,
  ].join('\n');
}

/* ── the one write ─────────────────────────────────────────── */

/**
 * @param {object} entry  see kitProperties()
 * @param {{ databaseId: string, schema: object, request: Function, warn?: Function }} notion
 *   request: notionRequest(), because createPage() takes no page body
 */
export async function createKitCard(entry, { databaseId, schema, request, warn = console.warn }) {
  const { properties, skipped } = knownProperties(kitProperties(entry), schema);
  if (skipped.length) warn(`  Warning: labels not written, fix these properties in Notion: ${skipped.join(', ')}`);
  return request('POST', '/pages', { parent: { database_id: databaseId }, properties, children: kitBlocks(entry) });
}

/* ── the kit behind a post ─────────────────────────────────── */

const MATCH_DAYS = 60;
const DAY_MS = 86_400_000;
const MIN_SCORE = 0.6;      // unrelated captions share almost no word pairs
const TIE = 0.02;
const MIN_WORDS = 8;        // below this a small edit is a large part of the text

const wordsOf = (caption) => slugKey(stripHashtags(String(caption ?? '').replace(/(?:\s*#[\p{L}\p{N}_]+)+\s*$/u, ''))).split('-').filter(Boolean);
const pairsOf = (words) => words.slice(1).map((word, i) => `${words[i]} ${word}`);

/** 0 to 1: how many pairs of neighbouring words two captions share. */
function similarity(a, b) {
  if (a.join(' ') === b.join(' ')) return a.length ? 1 : 0;
  if (Math.min(a.length, b.length) < MIN_WORDS) return 0;
  const left = pairsOf(a);
  const right = pairsOf(b);
  const shared = left.reduce(({ rest, count }, pair) => {
    const at = rest.indexOf(pair);
    return at < 0 ? { rest, count } : { rest: rest.toSpliced(at, 1), count: count + 1 };
  }, { rest: right, count: 0 }).count;
  return (2 * shared) / (left.length + right.length);
}

/**
 * The kit a post came from, or null when none or more than one fits.
 * @param {{ caption: string, publishedAt: string }} post  one Jorge published by hand
 * @param {object[]} kitCards  pages as Notion returns them. Cards that are not kits, or are
 *   already tied to a post, are ignored, so the whole database can be passed
 */
export function matchKit(post, kitCards) {
  const published = Date.parse(post.publishedAt ?? '');
  const words = wordsOf(post.caption);
  if (!Number.isFinite(published) || !words.length) return null;

  const isCandidate = (card) => {
    const age = published - Date.parse(card.created_time);
    return getSelect(card, 'Origin') === 'Kit' && !getRichText(card, 'IG Media ID').trim() && age >= 0 && age <= MATCH_DAYS * DAY_MS;
  };
  const [best, second] = kitCards.filter(isCandidate)
    .map((card) => ({ card, score: similarity(words, wordsOf(getRichText(card, 'Caption'))) }))
    .filter(({ score }) => score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score);
  if (!best || (second && best.score - second.score < TIE)) return null;
  return best.card;
}
