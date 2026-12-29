/* Tests for ig-checks.mjs, the gate a card passes before going to Instagram.
   Names are invented. The "must pass" sentences are ordinary Portuguese that
   looks like what a naive rule would catch. */
import {
  lintCaption, checkLabels, checkSources, checkRepeats, checkHashtags,
  checkOpening, runChecks, cardFromNotion, checkRealElement,
} from './ig-checks.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const rules = (fs) => [...new Set(fs.map(f => f.rule))];
const severities = (fs) => [...new Set(fs.map(f => f.severity))];

/* ── something real in it ── */
const textOnly = { origin: 'Pipeline', type: 'Single', assetSource: 'Text only', realElements: [], people: [] };
t('pipeline post, text only', rules(checkRealElement(textOnly)), ['no-real-element']);
t('pipeline post somebody marked None', rules(checkRealElement({ ...textOnly, assetSource: 'Real photo', realElements: ['None'] })), ['no-real-element']);
for (const [name, over] of [['with a real photo', { assetSource: 'Real photo' }], ['about a named person', { people: ['Major Taylor'] }], ['ticked by hand', { realElements: ['Named event or place'] }],
  ['made by Jorge', { origin: 'Jorge' }], ['made with others', { origin: 'Collaboration' }], ['a kit', { origin: 'Kit' }], ['a Reel', { type: 'Reel' }]]) t(`not refused: ${name}`, checkRealElement({ ...textOnly, ...over }), []);

/* ── lintCaption ── */
for (const s of [
  'A nota que eu dou pra esse pedal é dez.',
  'Cada slide dessa história tem um pedaço de mim.',
  'A legenda de hoje é curta: pedalei e voltei inteiro.',
  'Todo ciclista sabe. TODO MUNDO sabe.',
  'Coloque aqui nos comentários qual subida você odeia.',
  'Como a IA pode ajudar no seu treino? Eu testei.',
  'Como assistente do meu pai, aprendi cedo a remendar pneu.',
  'Ainda falta definir o percurso de domingo.',
  'Anota aí: pneu calibrado, caramanhola cheia {e} capacete <3',
  'Vale a nota: saia cedo.',
  'O km 60 – o pior deles – sempre chega.',
  'Vou inserir mais um treino aqui na semana.',
]) t(`passes: ${s}`, lintCaption(s), []);

for (const [rule, s] of [
  ['template-syntax', 'Hoje foi dia de {{HEADLINE}}.'],
  ['template-syntax', 'Pedal de ${km} km.'],
  ['template-syntax', 'Isso é **muito** bom.'],
  ['template-syntax', 'Meu tempo foi undefined.'],
  ['placeholder', 'Pedalei com [nome do amigo] hoje.'],
  ['placeholder', 'Leia em [link].'],
  ['placeholder', 'Lorem ipsum dolor sit amet.'],
  ['placeholder', 'Foram XXX km.'],
  ['todo', 'TODO: confirmar o ano'],
  ['todo', 'Bom pedal.\nFIXME'],
  ['todo', 'O percurso (a definir) sai cedo.'],
  ['internal-note', 'Bom pedal.\nNota interna: trocar a foto'],
  ['internal-note', 'Obs interna: revisar'],
  ['internal-note', 'Nota: essa legenda tem 300 caracteres.'],
  ['meta-instruction', 'Aqui está a legenda:\nBom pedal.'],
  ['meta-instruction', 'Legenda: bom pedal.'],
  ['meta-instruction', 'Slide 3: o vento'],
  ['meta-instruction', 'Bom pedal. (inserir link aqui)'],
  ['meta-instruction', 'Bom pedal.\n(312 caracteres)'],
  ['model-self-reference', 'Como um modelo de linguagem, não posso pedalar.'],
  ['model-self-reference', 'Como IA, não tenho pernas.'],
  ['em-dash', 'Pedalar \u2014 sempre.'],
  ['empty', '   '],
]) t(`flags ${rule}: ${s}`, rules(lintCaption(s)).includes(rule), true);

t('2200 characters is fine', lintCaption('a'.repeat(2200)), []);
t('2201 characters is not', rules(lintCaption('a'.repeat(2201))), ['too-long']);
const tags = (n) => Array.from({ length: n }, (_, i) => `#tag${i}`).join(' ');
t('5 hashtags fine', lintCaption(tags(5)), []);
t('more than the app takes is a warning', lintCaption(tags(6)).map(f => [f.rule, f.severity]), [['many-hashtags', 'warning']]);
t('30 hashtags are not refused', lintCaption(tags(30)).map(f => f.severity), ['warning']);
t('31 hashtags not', rules(lintCaption(tags(31))), ['too-many-hashtags']);
t('null caption is empty, not a crash', rules(lintCaption(null)), ['empty']);
/* Found in review: ordinary sentences that used to be blocked. */
for (const ok of [
  'Como ia não pedalar num domingo desses?',
  'Aqui vai uma opção de rota pra quem está começando.',
  'Segue a versão completa no blog.',
  'Câmara furada (trocar leva cinco minutos) não acaba com o pedal.',
  'Pressão do pneu (verificar antes de sair evita furo).',
]) t(`allowed: ${ok}`, lintCaption(ok), []);
for (const [bad, rule] of [
  ['Como IA, não posso pedalar.', 'model-self-reference'],
  ['Como um modelo de linguagem, eu não tenho bike.', 'model-self-reference'],
  ['Aqui está a legenda', 'meta-instruction'],
  ['Segue a versão final:\nBora pedalar', 'meta-instruction'],
  ['(inserir foto da serra)', 'meta-instruction'],
  ['Largada às 7h (confirmar)', 'todo'],
  ['[verificar: data da prova]', 'todo'],
]) t(`caught: ${bad}`, rules(lintCaption(bad)).includes(rule), true);
t('an ordinal is not a citation', checkSources({}, 'Segundo tiro a 110% do FTP e a perna já reclama. No segundo bloco, 90%.'), []);
t('a cited percentage still needs its source', checkSources({}, 'Segundo o IBGE, 56% da população se declara negra.')[0]?.severity ?? checkSources({}, 'Segundo o IBGE, 56% da população se declara negra.')[0]?.level, 'block');

const f = lintCaption('Antes [nome] depois')[0];
t('finding has excerpt and message', [f.excerpt.includes('[nome]'), typeof f.message, f.severity], [true, 'string', 'block']);
t('messages never use an em dash', lintCaption('x \u2014 y')[0].message.includes('\u2014'), false);

/* ── checkLabels ── */
const good = { pillar: 'Cycling', series: 'Cycling', objective: 'Discovery', origin: 'Pipeline' };
t('complete labels pass', checkLabels(good), []);
t('all four missing', checkLabels({}).map(x => x.rule), ['label-pillar', 'label-series', 'label-objective', 'label-origin']);
t('invalid option', rules(checkLabels({ ...good, pillar: 'cycling' })), ['label-pillar']);
t('blank series', rules(checkLabels({ ...good, series: '  ' })), ['label-series']);
t('series list enforced when given', rules(checkLabels(good, ['Outra'])), ['label-series']);
t('null labels', checkLabels(null).length, 4);

/* ── checkSources ── */
const none = { sources: [] };
for (const s of [
  'Em 2024 eu comecei a pedalar de verdade.',
  'Meu primeiro pedal em Santa Rita do Vale foi em 2023.',
  'Na primeira subida eu quase desisti.',
  'O primeiro ciclista a chegar paga o café.',
  'Subi a rampa de 12% sem descer da bike.',
  'Acordo 4h50 e rodo 60 km antes do trabalho.',
  'A única desculpa verdadeira é a chuva.',
  'Treino com 80% da frequência máxima.',
  'Quem pedala sabe o que é Sankofa.',
]) t(`no claim: ${s}`, checkSources(none, s), []);

for (const s of [
  'Em 1931, Zeferino Albuquim venceu a Volta das Serras.',
  'Dandara Quilombelli foi a primeira mulher negra a correr a prova.',
  'Lembro que Tibério Vasquel se tornou o primeiro africano a ganhar uma etapa.',
  'Segundo pesquisa, 73% dos ciclistas já sofreram fechada.',
  'Ele bateu o recorde mundial em 1968.',
]) t(`blocks: ${s}`, severities(checkSources(none, s)), ['block']);

for (const s of [
  'O Giro das Palmeiras de 2025 passou por Vila Nova.',
  'Zeferino Albuquim é eritreu.',
  'Mais de 300 mil pessoas pedalam na cidade.',
]) t(`warns: ${s}`, severities(checkSources(none, s)), ['warning']);

const claim = 'Em 1931, Zeferino Albuquim venceu a Volta das Serras.';
t('a source clears it', checkSources({ sources: [{ claim: 'x', url: 'https://example.org/a' }] }, claim), []);
t('a source without url does not', severities(checkSources({ sources: [{ claim: 'x' }] }, claim)), ['block']);
t('hashtags are not claims', checkSources(none, 'Bom dia. #Tour2025 #PrimeiroAfricano'), []);
t('missing labels object', severities(checkSources(undefined, claim)), ['block']);

/* ── checkRepeats ── */
const now = new Date('2026-06-30T12:00:00Z');
const card = { id: 'new', title: '2026-06-30-x', caption: 'Bom pedal.', topic: 'bike-fit', people: ['Zeferino Albuquim'], whatsNew: '' };
const old = (extra) => ({ id: 'old', date: '2026-06-01', title: 't', caption: '', topic: null, people: [], ...extra });
t('same topic blocks', severities(checkRepeats(card, [old({ topic: 'Bike Fit' })], now)), ['block']);
t('same person without accents or case blocks', severities(checkRepeats({ ...card, topic: null, people: ['Tibério Vasquel'] }, [old({ people: ['TIBERIO VASQUEL'] })], now)), ['block']);
t('whats new justifies it', checkRepeats({ ...card, whatsNew: 'Resultado novo' }, [old({ topic: 'bike-fit' })], now), []);
t('older than 90 days passes', checkRepeats(card, [old({ topic: 'bike-fit', date: '2026-03-01' })], now), []);
t('itself is ignored', checkRepeats(card, [{ ...card, date: '2026-06-29' }], now), []);
t('different subject passes', checkRepeats(card, [old({ topic: 'pneu', people: ['Outra Pessoa'] })], now), []);
t('old unlabelled card matched by caption only warns', severities(checkRepeats(card, [old({ caption: 'A história de ZEFERINO ALBUQUIM.' })], now)), ['warning']);
t('old unlabelled card matched by title slug warns', severities(checkRepeats(card, [old({ title: '2026-06-01-ajustes-de-bike-fit' })], now)), ['warning']);
t('unlabelled new card uses known people', severities(checkRepeats({ ...card, topic: null, people: [], caption: 'Sobre Dandara Quilombelli.' }, [old({ people: ['Dandara Quilombelli'] })], now)), ['warning']);
t('known topics from context', severities(checkRepeats({ id: 'n', caption: 'Meu rolo de treino.' }, [old({ caption: 'Rolo de treino vale?' })], now, { knownTopics: ['rolo-de-treino'] })), ['warning']);
t('whole words only', checkRepeats({ ...card, topic: 'pneu', people: [] }, [old({ caption: 'Um pneumático.' })], now), []);
t('empty history', checkRepeats(card, undefined, now), []);

/* ── checkHashtags ── */
t('identical set blocks, order and accents ignored', severities(checkHashtags('a #Pedal #CiclismoSP', 'b #ciclismosp #pedal')), ['block']);
t('one different tag passes', checkHashtags('#a #b', '#a #c'), []);
t('no hashtags passes', checkHashtags('a', 'b'), []);
t('no previous post passes', checkHashtags('#a', undefined), []);

/* ── checkOpening ── */
t('same opening warns', rules(checkOpening('Você já se perguntou por que eu treino cedo?', ['Você já se perguntou por que a chuva vem?'])), ['repeated-opening']);
t('different opening passes', checkOpening('Domingo choveu muito.', ['Segunda fez sol.']), []);
t('overused phrase warns', rules(checkOpening('Domingo. Na minha experiência, vale.', ['Oi. Na minha experiencia não.'])), ['overused-phrase']);
t('Aprendi twice warns', severities(checkOpening('Hoje aprendi algo.', ['Aprendi cedo.'])), ['warning']);
t('phrase used once is fine', checkOpening('Hoje aprendi algo.', ['Nada disso.']), []);
t('no history passes', checkOpening('Oi.', undefined), []);

/* ── runChecks ── */
const full = { ...good, id: 'c', title: 'c', caption: 'Domingo choveu muito. #pedal', topic: 'chuva', people: [], sources: [] };
t('clean card is ok', runChecks(full, { now, recentCards: [] }), { ok: true, blocks: [], warnings: [] });
const bad = runChecks({ ...full, pillar: null, caption: 'Na minha experiência [nome] #pedal' }, {
  now, recentCards: [old({ date: '2026-05-01', caption: 'Na minha experiência #outra' }), old({ id: 'p', date: '2026-06-29', caption: 'x #pedal' })],
});
t('blocks combine', rules(bad.blocks).sort(), ['label-pillar', 'placeholder', 'repeated-hashtags']);
t('warnings separate', rules(bad.warnings), ['overused-phrase']);
t('not ok', bad.ok, false);
t('warnings alone stay ok', runChecks({ ...full, caption: 'Zeferino Albuquim é eritreu.' }, { now }).ok, true);

/* ── cardFromNotion ── */
const rt = (s) => ({ rich_text: [{ plain_text: s }] });
const page = {
  id: 'p1', created_time: '2026-06-02T10:00:00.000Z',
  properties: {
    Name: { type: 'title', title: [{ plain_text: '2026-06-02-x' }] },
    Caption: rt('Oi'), Pillar: { select: { name: 'Cycling' } }, Topic: rt('bike-fit'),
    People: { multi_select: [{ name: 'Zeferino Albuquim' }] }, 'Whats New': rt(''),
    Sources: rt('Ano | da prova | https://example.org/a\nsem link\n'),
    'Publish Date': { date: null },
  },
};
const c = cardFromNotion(page);
t('maps fields', [c.id, c.title, c.caption, c.pillar, c.series, c.topic, c.people, c.date],
  ['p1', '2026-06-02-x', 'Oi', 'Cycling', null, 'bike-fit', ['Zeferino Albuquim'], '2026-06-02T10:00:00.000Z']);
t('parses sources', c.sources, [{ claim: 'Ano | da prova', url: 'https://example.org/a' }, { claim: 'sem link', url: null }]);
t('old card with no properties', cardFromNotion({ id: 'o', properties: {} }).people, []);

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
