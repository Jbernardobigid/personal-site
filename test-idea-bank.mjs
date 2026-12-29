/* Checks cycling-topics-bank.json, the hand-edited list every photo post and
   Reel starts from. A slip here is not caught later: a repeated topic slips past
   the 90-day rule, and the post builder treats every fact in the idea text as
   true. So this file refuses unsourced people and years, unknown labels and
   near-copies, and says which idea to fix. */
import { readFileSync } from 'node:fs';

const CATEGORIES = ['tips', 'humor', 'advocacy', 'history', 'identity', 'mind', 'gear', 'community', 'strava'];
// Exact option names of the Notion "IG Pipeline" database.
const PILLARS = ['Cycling', 'Black Identity', 'Technology', 'Entrepreneurship', 'Fatherhood', 'Learning', 'Career After 40'];
const OBJECTIVES = ['Discovery', 'Authority', 'Conversion'];
const FIELDS = ['id', 'category', 'idea', 'photo', 'pillar', 'objective', 'topic', 'people', 'sources'];

// Capitalised word pairs that are not people. An idea with any other pair must
// list it in `people`, which in turn demands a source.
const NOT_PEOPLE = [
  'Alto de Letras', 'Avenida Paulista', 'Black Panther Party', 'Burkina Faso', 'Código de Trânsito',
  'Dia Nacional do Ciclista', 'Equipe Olímpica de Refugiados', 'Estados Unidos', 'Fogo nos Racistas',
  'Giro Preto', 'Gran Fondo', 'La Frida', 'Los Angeles', 'Norte da África', 'Nova York', 'Olimpíada de Londres',
  'Olimpíada de Roma', 'Pan de Chicago', 'Pantera Negra', 'Praça Roosevelt', 'Preta Vem de Bike', 'São Paulo',
  'St. Louis', 'Tour de France Femmes', 'Tour de France', 'Tour du Faso', 'Volta da Colômbia',
];

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const DASHES = /[\u2013\u2014\u2015]/;
const YEAR = /\b(18|19|20)\d{2}\b/;
const LAW = /\b(lei|código de trânsito)\b/i;
const CAPITALISED_RUN = /\p{Lu}[\p{L}'’-]+(?:\s+(?:d[aeo]s?\s+)?\p{Lu}[\p{L}'’-]+)+/gu;

// Two ideas sharing this much of their vocabulary read as the same post.
const MAX_OVERLAP = 0.6;
const STOPWORDS = new Set(('a o as os um uma uns umas de da do das dos em na no nas nos e ou que quem se por pra pro para com sem '
  + 'mais mas como quando onde sua seu suas seus minha meu voce eu ele ela eles elas foi ser e a ao aos so nao ja ate '
  + 'primeiro primeira ciclista ciclistas ciclismo bike bicicleta pedal pedalar').split(' '));

/* ---------- validators: each returns a list of problems, empty when fine ---------- */

const isText = (v) => typeof v === 'string' && v.trim() !== '' && v === v.trim();

function sourceProblems(source) {
  const { claim, url } = source ?? {};
  return [
    !isText(claim) && 'source without a claim',
    // Notion stores one source per line as "claim | url".
    isText(claim) && /[|\n]/.test(claim) && 'claim contains "|" or a line break',
    isText(claim) && DASHES.test(claim) && 'long dash in a claim',
    !/^https:\/\/[^\s|]+$/.test(url ?? '') && `source url is not a clean https link: ${url}`,
  ].filter(Boolean);
}

function unlistedNames(idea) {
  const known = [...NOT_PEOPLE, ...idea.people];
  const text = known.reduce((rest, name) => rest.replaceAll(name, '·'), idea.idea);
  return text.match(CAPITALISED_RUN) ?? [];
}

function sourceDemand(idea) {
  if (idea.people.length) return `names ${idea.people.join(', ')}`;
  if (YEAR.test(idea.idea)) return 'states a year';
  if (LAW.test(idea.idea)) return 'cites the law';
  return null;
}

function labelProblems(idea) {
  return [
    !CATEGORIES.includes(idea.category) && `unknown category: ${idea.category}`,
    !PILLARS.includes(idea.pillar) && `unknown pillar: ${idea.pillar}`,
    !OBJECTIVES.includes(idea.objective) && `unknown objective: ${idea.objective}`,
    !SLUG.test(idea.topic ?? '') && `topic is not a slug: ${idea.topic}`,
    'photo' in idea && !/^[\w-]+$/.test(idea.photo) && `photo must be a basename without extension: ${idea.photo}`,
    ...Object.keys(idea).filter(k => !FIELDS.includes(k)).map(k => `unknown field: ${k}`),
  ].filter(Boolean);
}

function peopleProblems(idea) {
  if (!Array.isArray(idea.people)) return ['people must be a list'];
  const sources = idea.sources ?? [];
  if (!Array.isArray(sources)) return ['sources must be a list'];
  const demand = sourceDemand(idea);
  return [
    // Notion multi-select options cannot contain commas.
    ...idea.people.filter(p => !isText(p) || p.includes(',')).map(p => `bad person name: ${p}`),
    ...idea.people.filter(p => isText(p) && !idea.idea.includes(p)).map(p => `${p} is in people but not in the text`),
    ...unlistedNames(idea).map(n => `"${n}" looks like a person: add to people, or to NOT_PEOPLE in this test`),
    demand && sources.length === 0 && `${demand} but has no source`,
    ...sources.flatMap(sourceProblems),
  ].filter(Boolean);
}

function ideaProblems(idea) {
  if (!isText(idea.idea)) return [`${idea.id}: empty or untrimmed text`];
  return [
    DASHES.test(idea.idea) && 'long dash in the text',
    ...labelProblems(idea),
    ...peopleProblems(idea),
  ].filter(Boolean).map(p => `${idea.id}: ${p}`);
}

// Ids run <category>-01, -02, ... with no gap or repeat, so the next id is
// never ambiguous and the usage ledger never points at two ideas.
function idProblems(ideas) {
  return CATEGORIES.flatMap(category => {
    const got = ideas.filter(i => i.category === category).map(i => i.id);
    const want = got.map((_, n) => `${category}-${String(n + 1).padStart(2, '0')}`);
    return got.filter((id, n) => id !== want[n]).map(id => `${id}: out of sequence, repeated or in the wrong category`);
  });
}

function vocabulary(text) {
  const plain = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  return new Set((plain.match(/[a-z0-9]+/g) ?? []).filter(w => w.length > 1 && !STOPWORDS.has(w)));
}

function overlap(a, b) {
  const shared = [...a].filter(w => b.has(w)).length;
  return shared / (Math.min(a.size, b.size) || 1);
}

function pairs(list) {
  return list.flatMap((a, n) => list.slice(n + 1).map(b => [a, b]));
}

function duplicateProblems(ideas) {
  const words = new Map(ideas.map(i => [i, vocabulary(i.idea)]));
  return pairs(ideas)
    .filter(([a, b]) => overlap(words.get(a), words.get(b)) > MAX_OVERLAP)
    .map(([a, b]) => `${a.id} and ${b.id}: nearly the same wording`);
}

// Two ideas about the same person must share a topic, or the 90-day rule
// cannot see the repeat.
function personTopicProblems(ideas) {
  return pairs(ideas)
    .filter(([a, b]) => a.people?.length && b.people?.length && a.people[0] === b.people[0] && a.topic !== b.topic)
    .map(([a, b]) => `${a.id} and ${b.id}: both about ${a.people[0]} but with different topics`);
}

const bankProblems = (ideas) => [
  ...ideas.flatMap(ideaProblems),
  ...idProblems(ideas),
  ...duplicateProblems(ideas),
  ...personTopicProblems(ideas),
];

/* ---------- the validators themselves, on invented ideas ---------- */

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};

const source = { claim: 'Fulana venceu a prova', url: 'https://example.com/fulana' };
const good = {
  id: 'history-01', category: 'history', idea: 'Fulana Souza venceu a prova em 1950', pillar: 'Cycling',
  objective: 'Authority', topic: 'fulana-souza', people: ['Fulana Souza'], sources: [source],
};
const joke = { id: 'humor-01', category: 'humor', idea: 'O barulho que some na oficina', pillar: 'Cycling', objective: 'Discovery', topic: 'barulho', people: [] };
const problemsOf = (change, base = good) => ideaProblems({ ...base, ...change });

t('a complete idea passes', problemsOf({}), []);
t('an idea without facts needs no sources', problemsOf({}, joke), []);
t('unknown category', problemsOf({ category: 'historia' }), ['history-01: unknown category: historia']);
t('unknown pillar', problemsOf({ pillar: 'cycling' }), ['history-01: unknown pillar: cycling']);
t('missing objective', problemsOf({ objective: undefined }), ['history-01: unknown objective: undefined']);
t('missing topic', problemsOf({ topic: undefined }), ['history-01: topic is not a slug: undefined']);
t('accented topic', problemsOf({ topic: 'fulana-josé' }), ['history-01: topic is not a slug: fulana-josé']);
t('photo with extension', problemsOf({ photo: 'a.jpg' }), ['history-01: photo must be a basename without extension: a.jpg']);
t('misspelled field', problemsOf({ source: [] }), ['history-01: unknown field: source']);
t('missing people list', problemsOf({ people: undefined }), ['history-01: people must be a list']);
t('person without a source', problemsOf({ sources: [] }), ['history-01: names Fulana Souza but has no source']);
t('sources left out', problemsOf({ sources: undefined }), ['history-01: names Fulana Souza but has no source']);
t('person missing from the text', problemsOf({ people: ['Fulana Souza', 'Beltrano Reis'] }), ['history-01: Beltrano Reis is in people but not in the text']);
t('person nobody listed', problemsOf({ idea: 'Fulana Souza e Beltrano dos Reis venceram' }),
  ['history-01: "Beltrano dos Reis" looks like a person: add to people, or to NOT_PEOPLE in this test']);
t('a place is not a person', problemsOf({ idea: 'De São Paulo a Nova York em pé na bike' }, joke), []);
t('year without a source', problemsOf({ idea: 'A corrida que parou a cidade em 1933' }, joke), ['humor-01: states a year but has no source']);
t('a race number is not a year', problemsOf({ idea: 'O número 1718 nas costas' }, joke), []);
t('law without a source', problemsOf({ idea: 'O que a lei manda ter na bike' }, joke), ['humor-01: cites the law but has no source']);
t('http source', problemsOf({ sources: [{ ...source, url: 'http://example.com' }] }), ['history-01: source url is not a clean https link: http://example.com']);
t('source without a claim', problemsOf({ sources: [{ url: source.url }] }), ['history-01: source without a claim']);
t('claim that breaks the Notion line', problemsOf({ sources: [{ ...source, claim: 'a | b' }] }), ['history-01: claim contains "|" or a line break']);
t('long dash in the text', problemsOf({ idea: 'O barulho \u2014 que some' }, joke), ['humor-01: long dash in the text']);
t('empty text', problemsOf({ idea: ' ' }), ['history-01: empty or untrimmed text']);

const second = { ...joke, id: 'humor-02', idea: 'Previsão do tempo de domingo' };
t('ids in sequence', idProblems([joke, second]), []);
t('repeated id', idProblems([joke, { ...second, id: 'humor-01' }]), ['humor-01: out of sequence, repeated or in the wrong category']);
t('skipped id', idProblems([joke, { ...second, id: 'humor-03' }]), ['humor-03: out of sequence, repeated or in the wrong category']);
t('reworded copy', duplicateProblems([joke, { ...second, idea: 'O tal barulho que sempre some na porta da oficina' }]),
  ['humor-01 and humor-02: nearly the same wording']);
t('different ideas', duplicateProblems([joke, second]), []);
t('same person, two topics', personTopicProblems([good, { ...good, id: 'history-02', topic: 'outra-coisa' }]),
  ['history-01 and history-02: both about Fulana Souza but with different topics']);

/* ---------- the real bank ---------- */

const { ideas } = JSON.parse(readFileSync(new URL('./cycling-topics-bank.json', import.meta.url), 'utf8'));
const found = bankProblems(ideas);
found.forEach(p => console.log(`  ${p}`));
t('the bank has no problems', found.length, 0);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
