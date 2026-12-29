/* Tests for the labels, hashtags and call-to-action rules of an Instagram post. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  OPTIONS, PILLAR_BY_ID, CAPTION_SCHEMA, parseIdeaLabels, buildLabels, chooseHashtags,
  loadHashtagHistory, saveHashtagHistory, captionCtaRule, slideCtaRule, captionWarnings, stripHashtags,
} from './ig-labels.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const has = (name, text, re) => t(name, re.test(text), true);
const lacks = (name, text, re) => t(name, re.test(text), false);

/* ── the idea's own labels ─────────────────────────────────── */

const EMPTY = { pillar: null, objective: null, topic: null, people: [], sources: [] };
t('nothing passed', parseIdeaLabels(undefined), { given: false, labels: EMPTY, warnings: [] });
t('empty string', parseIdeaLabels('').given, false);
const good = { pillar: 'Black Identity', objective: 'Authority', topic: 'major-taylor', people: ['Major Taylor'],
  sources: [{ claim: 'Foi campeão mundial em 1899', url: 'https://example.org/taylor' }] };
t('valid labels kept', parseIdeaLabels(JSON.stringify(good)), { given: true, labels: good, warnings: [] });
t('older idea without labels', parseIdeaLabels('{}'), { given: true, labels: EMPTY, warnings: [] });
t('unknown options become null, never the nearest one', parseIdeaLabels(JSON.stringify({ pillar: 'cycling', objective: 'Reach' })).labels, EMPTY);
t('nulls from the picker', parseIdeaLabels(JSON.stringify({ pillar: null, objective: null, topic: null, people: null, sources: null })), { given: true, labels: EMPTY, warnings: [] });
t('a topic that is not a slug', parseIdeaLabels(JSON.stringify({ topic: 'Major Taylor' })).labels.topic, null);
t('people: trimmed, unique, text only', parseIdeaLabels(JSON.stringify({ people: [' Kittie Knox ', 'Kittie Knox', '', 7] })).labels.people, ['Kittie Knox']);
t('sources without a real link are dropped', parseIdeaLabels(JSON.stringify({ sources: [{ claim: 'a', url: 'example.org' }, { claim: '', url: 'https://x.org' }, null, { claim: 'b', url: 'https://x.org' }] })).labels.sources, [{ claim: 'b', url: 'https://x.org' }]);
for (const bad of ['{nope', '[]', '"x"', 'null']) {
  const got = parseIdeaLabels(bad);
  t(`unreadable labels (${bad}): empty plus a warning`, [got.labels, got.warnings.length], [EMPTY, 1]);
}

/* ── labels.json ───────────────────────────────────────────── */

const base = { idea: parseIdeaLabels(JSON.stringify(good)), pillarId: null, hasBlogPost: false, photoRendered: true,
  hook: 'Question', cta: 'Save', cover: 'Quem foi o primeiro?', caption: 'Texto. Guarda pra prova.',
  sources: good.sources, personalClaims: [], warnings: [] };
const full = buildLabels({ ...base, extras: false });
t('full example, in the contract order', full, {
  pillar: 'Black Identity', series: 'Cycling', objective: 'Authority', origin: 'Pipeline', hook: 'Question', cta: 'Save',
  assetSource: 'Real photo', topic: 'major-taylor', people: ['Major Taylor'], sources: good.sources, labelCheck: 'Suggested',
  personalClaims: [], warnings: [],
});
t('what is real is only said after the switch', ['realElements' in buildLabels({ ...base, extras: false }), buildLabels({ ...base, extras: true }).realElements], [false, ['Real photo or video', 'Named person or group']]);
t('no photo on any slide', buildLabels({ ...base, photoRendered: false }).assetSource, 'Text only');
t('blog post keeps its series', buildLabels({ ...base, hasBlogPost: true }).series, 'Blog-derived');
t('hook and CTA outside the options', [buildLabels({ ...base, hook: 'Curiosity' }).hook, buildLabels({ ...base, cta: 'salvar' }).cta], [null, null]);
t('"Question" hook without a question on the cover', buildLabels({ ...base, cover: 'Major Taylor' }).hook, null);
t('"Question" CTA without a question in the caption', buildLabels({ ...base, cta: 'Question' }).cta, null);
t('"None" is a real CTA value', buildLabels({ ...base, cta: 'None' }).cta, 'None');

const bare = { ...base, idea: parseIdeaLabels(undefined) };
t('no idea labels: the --pillar given by hand is used', buildLabels({ ...bare, pillarId: 'fatherhood' }).pillar, 'Fatherhood');
t('no idea labels and no pillar', buildLabels(bare).pillar, null);
t('idea without a pillar: --pillar is only a default there, so null', buildLabels({ ...base, idea: parseIdeaLabels('{}'), pillarId: 'cycling' }).pillar, null);
has('missing labels are listed for Jorge', buildLabels({ ...base, idea: parseIdeaLabels('{}') }).warnings.join(' '), /Pillar, Objective, Topic/);
t('warnings come along', buildLabels({ ...base, warnings: ['x'] }).warnings, ['x']);
t('unreadable idea labels reach the card', buildLabels({ ...base, idea: parseIdeaLabels('{nope') }).warnings.length, 2);
t('no em dash in text for Jorge', buildLabels({ ...base, sources: [{ claim: 'Taylor — campeão', url: 'https://x.org' }] }).sources[0].claim, 'Taylor, campeão');
t('every pillar id maps to a Notion option', Object.values(PILLAR_BY_ID).every(p => OPTIONS.pillar.includes(p)), true);
t('the model is never offered a keyword nobody answers', CAPTION_SCHEMA.properties.cta.enum.includes('Comment keyword'), false);

/* ── hashtags ──────────────────────────────────────────────── */

const pool = ['#CiclismoNegro', '#CiclismoSP', '#BlackCycling', '#PedalaNegro', '#TeamAfricaRising'];
const brand = ['#DePretoPraPreto'];
const choose = (proposed, history = [], over = {}) => chooseHashtags({ id: 'novo', proposed, pool, brand, history, ...over });
const past = (...sets) => sets.map((tags, i) => ({ id: `p${i}`, tags }));
const key = (tags) => tags.map(x => x.toLowerCase()).sort().join(' ');

t('subject tags plus the brand', choose(['#MajorTaylor', '#HistóriaNegra', '#CiclismoDePista']), ['#MajorTaylor', '#HistóriaNegra', '#CiclismoDePista', '#DePretoPraPreto']);
t('missing # is added', choose(['MajorTaylor', 'HistoriaNegra']).slice(0, 2), ['#MajorTaylor', '#HistoriaNegra']);
t('bad formats dropped', choose(['#Major Taylor', '#2026', '#a', '##', '#oi!', '', null, 7, '#Pista', '#Mundial']).slice(0, -1), ['#Pista', '#Mundial']);
t('duplicates by case or accent dropped', choose(['#História', '#historia', '#Pista']).length, 3);
t('never more than 5', choose(['#Aa1', '#Bb2', '#Cc3', '#Dd4', '#Ee5', '#Ff6', '#Gg7']).length, 5);
t('brand proposed by the model is not repeated', choose(['#depretoprapreto', '#Pista', '#Mundial']).filter(x => /depreto/i.test(x)).length, 1);
t('too few proposals: filled from the pillar', choose([]).length, 3);
t('fill prefers the tags used longest ago', choose([], past(['#CiclismoNegro', '#CiclismoSP', '#DePretoPraPreto'])).slice(0, 2), ['#BlackCycling', '#PedalaNegro']);

const same = ['#Pista', '#Mundial', '#DePretoPraPreto'];
const changed = choose(['#Pista', '#Mundial'], past(same));
t('same set as a recent post is changed', key(changed) === key(same), false);
t('and stays between 3 and 5', changed.length >= 3 && changed.length <= 5, true);
t('order, case and accents do not make a set different', key(choose(['#mundial', '#PISTA'], past(same))) === key(same), false);
t('a rebuild of the same post may keep its tags', choose(['#Pista', '#Mundial'], [{ id: 'novo', tags: same }]), same);
let history = [];
for (let i = 0; i < 20; i++) history = [...history, { id: `r${i}`, tags: choose(['#Pista', '#Mundial'], history, { id: `r${i}` }) }];
const repeats = history.filter((h, i) => history.slice(Math.max(0, i - 5), i).some(p => key(p.tags) === key(h.tags)));
t('twenty identical proposals in a row never repeat within five posts', repeats.length, 0);
t('all of them valid sizes', history.every(h => h.tags.length >= 3 && h.tags.length <= 5), true);
const frozen = Object.freeze(['#Pista', '#Mundial']);
choose(frozen, Object.freeze(past(same)));
t('inputs untouched', frozen, ['#Pista', '#Mundial']);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-labels-'));
const file = path.join(dir, 'hashtags.json');
const said = [];
t('no history yet', [loadHashtagHistory(file, m => said.push(m)), said.length], [[], 0]);
saveHashtagHistory({ id: 'a', tags: ['#A1'] }, file);
saveHashtagHistory({ id: 'b', tags: ['#B1'] }, file);
saveHashtagHistory({ id: 'a', tags: ['#A2'] }, file);
t('one entry per post, newest last', loadHashtagHistory(file).map(h => [h.id, h.tags]), [['b', ['#B1']], ['a', ['#A2']]]);
fs.writeFileSync(file, '{broken');
t('a broken history is reported and does not stop the build', [loadHashtagHistory(file, m => said.push(m)), said.length], [[], 1]);
fs.rmSync(dir, { recursive: true, force: true });

/* ── calls to action ───────────────────────────────────────── */

for (const objective of [...OPTIONS.objective, null]) {
  for (const hasBlogPost of [true, false]) {
    const rule = captionCtaRule({ objective, hasBlogPost, blogCta: 'BLOG CTA' });
    has(`caption rule bans the generic asks (${objective}, blog ${hasBlogPost})`, rule, /NEVER write "Salva esse post"/);
    t(`blog line only for blog posts (${objective}, ${hasBlogPost})`, rule.includes('BLOG CTA'), hasBlogPost);
    if (!hasBlogPost) has(`"None" is allowed (${objective})`, rule, /"None"/);
  }
}
const differs = new Set(OPTIONS.objective.map(objective => captionCtaRule({ objective, hasBlogPost: false })));
t('each objective gets its own rule', differs.size, 3);
has('conversion without a blog post points to the newsletter', captionCtaRule({ objective: 'Conversion', hasBlogPost: false }), /newsletter/);
lacks('the closing slide of a standalone post never asks for a bio click', slideCtaRule({ objective: 'Conversion', hasBlogPost: false }).replace(/NEVER[^\n]*/g, ''), /Link na bio/);
has('the closing slide bans the generic asks too', slideCtaRule({ objective: 'Discovery', hasBlogPost: false }), /NEVER write "Salva esse post"/);

t('clean caption: no warning', captionWarnings('Qual foi a última subida que te fez parar?'), []);
t('overused opening', captionWarnings('Aprendi que pedal é ritmo.').length, 1);
t('overused opening, other phrase and case', captionWarnings('na minha experiência, pedal é ritmo.').length, 1);
t('the same word later in the text is fine', captionWarnings('No pedal de ontem eu aprendi isso.'), []);
t('generic ask', captionWarnings('Texto.\n\nSalva esse post 📌').length, 1);
t('specific ask is fine', captionWarnings('Salva esse post pra conferir a pressão antes do próximo pedal.'), []);

t('hashtags the model wrote into the caption are removed', stripHashtags('Texto.\n\n#Um #Dois'), 'Texto.');
t('a hashtag inside a sentence keeps its word', stripHashtags('O #Mundial foi ontem.\nFim.'), 'O Mundial foi ontem.\nFim.');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
