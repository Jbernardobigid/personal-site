/**
 * ig-checks.mjs
 * Decides whether an Instagram card may go out. Pure functions: no network, no
 * Claude calls, inputs are never changed. Every finding is
 * { rule, excerpt, message, severity: 'block' | 'warning' }, message in
 * Portuguese because it lands on the card.
 *
 * Source heuristic (checkSources), applied only when the card has no source with
 * a URL. Hashtags are ignored and each sentence is judged on its own:
 *   block    (a) "primeiro/único" + africano, negra, mulher, atleta, campeão...
 *                with a name, a year or "da história/do mundo";
 *            (b) a full name + a year + a third-person feat (venceu, se tornou,
 *                nasceu, foi o primeiro...);
 *            (c) "recorde" with a name or a year;
 *            (d) a percentage or "N em cada N" about people or attributed to a
 *                study ("segundo", "pesquisa", "dos ciclistas").
 *   warning  a full name with a year or a nationality, or a large count
 *            ("300 mil", "milhões").
 *   nothing  first-person sentences with no third-person feat, so "meu primeiro
 *            pedal em 2023" and "subi 12%" pass.
 * A "full name" is two or more capitalised words, so single-name claims slip
 * through. The fact-check pass is the real verification; this is the backstop.
 *
 * A repeat found through Topic/People blocks. One found only by reading the
 * title and caption of a card without those fields is a warning.
 */

import { getTitle, getSelect, getRichText, getMultiSelect, getDate } from './notion-api.mjs';
import { slugKey, subjectKeys, ROTATION_DAYS } from './topic-rotation.mjs';
import { REAL_ELEMENTS_FIELD, hasRealElement } from './ig-real-elements.mjs';

const MAX_CAPTION = 2200;
const MAX_HASHTAGS = 30;
const APP_HASHTAGS = 5;        // the app stops there; the API does not, so this one only warns
const RECENT_OPENINGS = 5;
const OPENING_WORDS = 4;

const PILLARS = ['Cycling', 'Black Identity', 'Technology', 'Entrepreneurship', 'Fatherhood', 'Learning', 'Career After 40'];
const OBJECTIVES = ['Discovery', 'Authority', 'Conversion'];
const ORIGINS = ['Pipeline', 'Kit', 'Jorge', 'Collaboration'];

const finding = (severity, rule, message, excerpt = '') => ({ rule, excerpt, message, severity });
const block = (...args) => finding('block', ...args);
const warning = (...args) => finding('warning', ...args);

// Lowercase without accents, so one ASCII pattern covers every spelling.
const fold = (text) => String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const hashtagsIn = (text) => String(text ?? '').match(/#[\p{L}\p{N}_]+/gu) ?? [];

/* ── caption text ──────────────────────────────────────────── */

const LINT_RULES = [
  ['template-syntax', 'Sobrou marcação de modelo no texto.', [
    /\{\{[^}\n]*\}\}?/, /\$\{[^}\n]*\}/, /<%|%>/, /\*\*[^*\n]+\*\*/, /```/,
    /\[object Object\]/, /\bundefined\b/, /\bNaN\b/,
  ]],
  ['placeholder', 'Há um espaço reservado que não foi preenchido.', [
    /\[\s*(?:inserir|insira|nome|link|data|foto|número|cidade|local|preencher|completar|adicionar|colocar|x+|\.\.\.)(?![\p{L}])[^\]\n]*\]/iu,
    /<(?:nome|link|data|foto|cidade|local|inserir)[^>\n]{0,30}>/i,
    /\blorem ipsum\b/i, /\bX{3,}\b/,
  ]],
  ['todo', 'Há uma pendência anotada no texto.', [
    /\bTODO\s*:|\[TODO\]|\bFIXME\b|\bTBD\b|^\s*TODO\s*$/m,
    /[[(]\s*(?:a definir|a confirmar|confirmar|verificar|pendente)\s*(?::[^\])\n]*)?[\])]/i,
    /^\s*PENDENTE\s*:/m,
  ]],
  ['internal-note', 'Há uma nota interna no texto.', [
    /^\s*(?:notas? (?:interna|do editor|para \p{Lu}\p{L}+)|obs\.? interna|observação interna|internal note)\s*:/imu,
    /^\s*(?:nota|obs\.?)\s*:\s*(?:a|essa|esta|o|esse|este) (?:legenda|post|texto|slide)\b/im,
    /[[(]\s*nota\s*:[^\])\n]*[\])]/i,
  ]],
  ['meta-instruction', 'Há uma instrução de produção no texto.', [
    /^\s*(?:legenda|caption|hashtags|gancho|hook|cta|título|slide \d+|opção \d+|versão \d+)\s*:/im,
    /^\s*(?:aqui (?:está|vai) (?:a |uma )?(?:sua )?|segue (?:a |uma )?)(?:legenda(?![\p{L}])|(?:opção|versão)[^.!?\n]{0,40}:\s*$)|^\s*here(?:'s| is) (?:the|a|your) caption/imu,
    /[[(]\s*(?:inserir|insira|adicionar|adicione|colocar|coloque|incluir|trocar|substituir|insert|add)\s+(?:(?:aqui|o|a|os|as|um|uma|the|your)\s+)?(?:foto|imagem|link|nome|data|número|fonte|legenda|hashtags?|texto|vídeo|photo|image|name|date|caption|text)(?![\p{L}])[^\])\n]*[\])]/iu,
    /^\s*\(?\s*\d{2,4} caracteres\s*\)?\s*$/im,
  ]],
  ['model-self-reference', 'O texto fala como se fosse o modelo de IA.', [
    /\bcomo (?:um modelo(?: de linguagem)?|modelo de linguagem|(?:um )?assistente de ia|uma ia|uma inteligência artificial),? (?:eu )?(?:não|posso|consigo|tenho|sou)(?![\p{L}])/iu,
    /\b[Cc]omo IA,? (?:eu )?(?:não|posso|consigo|tenho|sou)(?![\p{L}])/u,
    /\bsou (?:um )?(?:modelo de linguagem|assistente de ia|uma ia|uma inteligência artificial)\b/i,
    /\bas an ai\b|\bmeu conhecimento vai até\b|\bminha data de corte\b/i,
  ]],
  ['em-dash', 'O texto tem travessão. Troque por vírgula ou ponto.', [/[\u2014\u2015]/]],
];

function excerptAround(text, index, length) {
  return text.slice(Math.max(0, index - 20), index + length + 20).replace(/\s+/g, ' ').trim();
}

export function lintCaption(text) {
  const caption = String(text ?? '').normalize('NFC');
  if (!caption.trim()) return [block('empty', 'A legenda está vazia.')];

  const found = LINT_RULES.flatMap(([rule, message, patterns]) => {
    const match = patterns.map(p => p.exec(caption)).find(Boolean);
    return match ? [block(rule, message, excerptAround(caption, match.index, match[0].length))] : [];
  });
  const length = [...caption].length;
  if (length > MAX_CAPTION) {
    found.push(block('too-long', `A legenda tem ${length} caracteres. O limite é ${MAX_CAPTION}.`, caption.slice(0, 40)));
  }
  const tags = hashtagsIn(caption).length;
  if (tags > MAX_HASHTAGS) {
    found.push(block('too-many-hashtags', `São ${tags} hashtags. O limite é ${MAX_HASHTAGS}.`));
  } else if (tags > APP_HASHTAGS) {
    found.push(warning('many-hashtags', `São ${tags} hashtags. O aplicativo do Instagram aceita ${APP_HASHTAGS}.`));
  }
  return found;
}

/* ── labels ────────────────────────────────────────────────── */

export function checkLabels(labels, validSeries = null) {
  const fields = [['pillar', 'Pillar', PILLARS], ['series', 'Series', validSeries], ['objective', 'Objective', OBJECTIVES], ['origin', 'Origin', ORIGINS]];
  return fields.flatMap(([key, name, options]) => {
    const value = String(labels?.[key] ?? '').trim();
    if (!value) return [block(`label-${key}`, `Falta preencher ${name}.`)];
    if (options && !options.includes(value)) return [block(`label-${key}`, `${name} tem um valor que não existe.`, value)];
    return [];
  });
}

/* ── sources ───────────────────────────────────────────────── */

const FULL_NAME = /\p{Lu}[\p{Ll}'’]+(?:\s+(?:(?:de|da|do|dos|das|van|von)\s+)?\p{Lu}[\p{Ll}'’]+)+/u;
// All matched against folded text.
const YEAR = /\b(?:18|19|20)\d{2}\b/;
const SUPERLATIVE = /\b(?:primeir[oa]|unic[oa]) (?:\w+ )?(?:african[oa]|brasileir[oa]|american[oa]|afro\w*|negr[oa]|pret[oa]|mulher|homem|atleta|campea?o?)\b/;
const OF_HISTORY = /\bda historia\b|\bdo mundo\b/;
const FEAT = /\b(?:venceu|conquistou|ganhou|se tornou|tornou-se|se tornaram|nasceu|morreu|vestiu|bateu|quebrou|desafiou|estreou|foi (?:o |a )?(?:primeir[oa]|unic[oa]|campe\w*)|virou campe\w*)\b/;
const RECORD = /\brecorde\b/;
const NATIONALITY = /\b(?:eritre\w+|etiope|queni\w+|ruandes\w*|sul-african[oa]|brasileir[oa]|american[oa]|frances\w*|belga|italian[oa]|colombian[oa]|britanic[oa]|eslovenos?|dinamarques\w*)\b/;
const RATIO = /\d+(?:[.,]\d+)?\s*%|\b\d+ (?:em|de) cada \d+\b/;
// "segundo o IBGE" cites someone; "no segundo bloco" just counts.
const ABOUT_PEOPLE = /\b(?:segundo (?:os?|as?|uma?|dados|pesquisas?)|pesquisa|estudo|dados|levantamento|d[oa]s (?:brasileir\w+|ciclistas|motoristas|atletas|profissionais|mulheres|homens|empresas|mortes|acidentes))\b/;
const BIG_COUNT = /\b(?:milhao|milhoes|bilhoes)\b|\b\d+ mil (?:\w+ )?(?:pessoas|ciclistas|brasileiros|empresas|mortes|acidentes)\b/;
const FIRST_PERSON = /\b(?:eu|meu|minha|meus|minhas|comigo|nosso|nossa|a gente|pedalei|comecei|fiz|fui|tenho|estou|treinei|subi|corri|completei|aprendi|lembro|acompanhei)\b/;

function judgeSentence(sentence) {
  const s = fold(sentence);
  const feat = FEAT.test(s);
  if (FIRST_PERSON.test(s) && !feat) return null;
  const named = FULL_NAME.test(sentence);
  const year = YEAR.test(s);
  const clear = (SUPERLATIVE.test(s) && (named || year || OF_HISTORY.test(s)))
    || (named && year && feat)
    || (RECORD.test(s) && (named || year))
    || (RATIO.test(s) && ABOUT_PEOPLE.test(s));
  if (clear) return 'block';
  return (named && (year || NATIONALITY.test(s))) || BIG_COUNT.test(s) ? 'warning' : null;
}

export function checkSources(labels, caption) {
  if ((labels?.sources ?? []).some(src => /^https?:\/\//i.test(src?.url ?? ''))) return [];
  const sentences = String(caption ?? '').normalize('NFC')
    .replace(/#[\p{L}\p{N}_]+/gu, '')
    .split(/(?<=[.!?])\s+|\n+/);
  const judged = sentences.map(sentence => ({ sentence: sentence.trim(), level: judgeSentence(sentence) }));
  const worst = judged.find(j => j.level === 'block') ?? judged.find(j => j.level === 'warning');
  if (!worst) return [];
  const message = worst.level === 'block'
    ? 'Há uma afirmação verificável sem fonte. Preencha Sources (uma por linha: afirmação | link).'
    : 'Talvez haja um fato sem fonte. Confira antes de aprovar.';
  return [finding(worst.level, 'missing-source', message, worst.sentence.slice(0, 160))];
}

/* ── repeats ───────────────────────────────────────────────── */

// Whole-word match of a slug inside the card's title and caption.
const mentions = (card, key) => `-${slugKey(`${card.title ?? ''} ${card.caption ?? ''}`)}-`.includes(`-${key}-`);

function sharedSubject(card, other, vocabulary) {
  const mine = subjectKeys(card);
  const theirs = subjectKeys(other);
  const exact = mine.find(k => theirs.includes(k));
  if (exact) return { key: exact, severity: 'block' };
  // Text fallback, only for whichever side has no Topic or People.
  const loose = (theirs.length === 0 && (mine.length ? mine : vocabulary).find(k => mentions(other, k) && (mine.length || mentions(card, k))))
    || (mine.length === 0 && theirs.find(k => mentions(card, k)));
  return loose ? { key: loose, severity: 'warning' } : null;
}

export function checkRepeats(card, recentCards = [], now = new Date(), { knownPeople = [], knownTopics = [] } = {}) {
  if (String(card.whatsNew ?? '').trim()) return [];
  const windowStart = now.getTime() - ROTATION_DAYS * 86_400_000;
  const vocabulary = [...new Set([
    ...subjectKeys({ people: [...knownPeople, ...knownTopics] }),
    ...recentCards.flatMap(c => subjectKeys(c)),
  ])];

  return recentCards
    .filter(other => other.id !== card.id && Date.parse(other.date) >= windowStart)
    .flatMap(other => {
      const hit = sharedSubject(card, other, vocabulary);
      if (!hit) return [];
      const when = String(other.date).slice(0, 10);
      const message = hit.severity === 'block'
        ? `O assunto "${hit.key}" já saiu em ${when}. Preencha Whats New para justificar a repetição.`
        : `O assunto "${hit.key}" parece ter saído em ${when}. Confira antes de aprovar.`;
      return [finding(hit.severity, 'repeated-subject', message, other.title ?? '')];
    });
}

/* ── hashtags and openings ─────────────────────────────────── */

const tagSet = (caption) => [...new Set(hashtagsIn(caption).map(fold))].sort().join(' ');

export function checkHashtags(caption, previousCaption) {
  const current = tagSet(caption);
  if (!current || current !== tagSet(previousCaption)) return [];
  return [block('repeated-hashtags', 'As hashtags são idênticas às do post anterior. Troque pelo menos uma.', current)];
}

const OVERUSED = [['na minha experiencia', 'Na minha experiência'], ['aprendi', 'Aprendi'], ['acredito que', 'Acredito que']];

function opening(caption) {
  const first = fold(caption).trim().split(/[.!?\n]/)[0];
  return first.match(/[a-z0-9]+/g)?.slice(0, OPENING_WORDS).join(' ') ?? '';
}

/** recentCaptions is newest first. */
export function checkOpening(caption, recentCaptions = []) {
  const recent = recentCaptions.slice(0, RECENT_OPENINGS);
  const start = opening(caption);
  const found = start && recent.some(c => opening(c) === start)
    ? [warning('repeated-opening', 'A legenda começa igual a um post recente.', start)]
    : [];
  const has = (text, phrase) => new RegExp(`\\b${phrase}\\b`).test(fold(text));
  const overused = OVERUSED
    .filter(([phrase]) => has(caption, phrase) && recent.some(c => has(c, phrase)))
    .map(([, label]) => warning('overused-phrase', `"${label}" já apareceu em um post recente.`, label));
  return [...found, ...overused];
}

/* ── something real in it ──────────────────────────────────── */

/** Only for photo posts the pipeline made. What Jorge makes is never refused for this. */
export function checkRealElement(card) {
  if (card.origin !== 'Pipeline' || card.type === 'Reel' || hasRealElement(card)) return [];
  return [block('no-real-element', `Nada real neste post. Marque em ${REAL_ELEMENTS_FIELD} o que aparece nele, ou troque por um com foto, pessoa ou lugar de verdade.`)];
}

/* ── all together ──────────────────────────────────────────── */

/**
 * context: { now, recentCards, previousCaption, knownPeople, knownTopics, validSeries, requireRealElement }.
 * recentCards are the published (or already approved) cards to compare with.
 */
export function runChecks(card, context = {}) {
  const { now = new Date(), recentCards = [], validSeries = null } = context;
  const newestFirst = recentCards
    .filter(c => c.id !== card.id)
    .sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
  const captions = newestFirst.map(c => c.caption ?? '');
  const all = [
    ...lintCaption(card.caption),
    ...checkLabels(card, validSeries),
    ...checkSources(card, card.caption),
    ...checkRepeats(card, recentCards, now, context),
    ...checkHashtags(card.caption, context.previousCaption ?? captions[0]),
    ...checkOpening(card.caption, captions),
    ...(context.requireRealElement ? checkRealElement(card) : []),
  ];
  const blocks = all.filter(f => f.severity === 'block');
  return { ok: blocks.length === 0, blocks, warnings: all.filter(f => f.severity === 'warning') };
}

/* ── Notion page -> card ───────────────────────────────────── */

// "claim | url" per line; the claim itself may contain "|".
function parseSources(text) {
  return text.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const match = /^(.*?)\s*\|?\s*(https?:\/\/\S+)$/i.exec(line);
    return match ? { claim: match[1], url: match[2] } : { claim: line, url: null };
  });
}

export function cardFromNotion(page) {
  return {
    id: page.id,
    title: getTitle(page),
    date: getDate(page, 'Publish Date') ?? page.created_time ?? null,
    caption: getRichText(page, 'Caption'),
    pillar: getSelect(page, 'Pillar'),
    series: getSelect(page, 'Series'),
    objective: getSelect(page, 'Objective'),
    origin: getSelect(page, 'Origin'),
    type: getSelect(page, 'Type'),
    assetSource: getSelect(page, 'Asset Source'),
    realElements: getMultiSelect(page, REAL_ELEMENTS_FIELD),
    topic: getRichText(page, 'Topic') || null,
    people: getMultiSelect(page, 'People'),
    whatsNew: getRichText(page, 'Whats New'),
    sources: parseSources(getRichText(page, 'Sources')),
  };
}
