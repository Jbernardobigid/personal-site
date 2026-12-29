/* Tests for the Notion queue: the card built from a carousel folder, and the main flow
   with a fake Notion and a fake git. Importing the script must not run it. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readCarousel, cardProperties, labelProperties, knownProperties, queuePending } from './queue-to-notion.mjs';
import { cardFromNotion, runChecks } from './ig-checks.mjs';
import { createChecks } from './publish-checks.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const has = (name, text, re) => { const ok = re.test(text); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: ${re} not in "${text}"`); };
const throws = async (name, run, re) => {
  try { await run(); fail++; console.log(`FAIL ${name}: did not throw`); }
  catch (e) { const ok = re.test(e.message); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: threw "${e.message}"`); }
};
const plain = (p) => p?.rich_text.map((x) => x.text.content).join('');
const option = (p) => p?.select.name;

/* ── fixtures ──────────────────────────────────────────────── */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-queue-'));
const line = '─────────────────────────────────';
const captionTxt = ({ format = 'CAROUSEL', pillar = 'cycling', blog = 'no', caption = 'Legenda.\n\n#Um #Dois #Tres' } = {}) =>
  `POST FORMAT: ${format} (2 slides)\nDATE: 2026-01-05\nPILLAR: ${pillar}\nFROM BLOG: ${blog}\n\n${line}\n${caption}\n${line}\n\nSLIDES: slide-01.png`;
const LABELS = {
  pillar: 'Black Identity', series: 'Cycling', objective: 'Authority', origin: 'Pipeline', hook: 'Question', cta: 'Save',
  assetSource: 'Real photo', topic: 'major-taylor', people: ['Major Taylor'],
  sources: [{ claim: 'Campeão mundial em 1899', url: 'https://example.org/a' }, { claim: 'Correu em\nMontreal', url: 'https://example.org/b' }],
  labelCheck: 'Suggested', personalClaims: ['Pedalei 100 km ontem'], warnings: ['Sem rótulo: Topic.'],
};
function carousel(id, { labels, ...caption } = {}) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['slide-01.png', 'slide-02.png']) fs.writeFileSync(path.join(dir, f), 'png');
  fs.writeFileSync(path.join(dir, 'caption.txt'), captionTxt(caption));
  if (labels !== undefined) fs.writeFileSync(path.join(dir, 'labels.json'), typeof labels === 'string' ? labels : JSON.stringify(labels));
  return dir;
}
const FULL_SCHEMA = {
  Pillar: { type: 'select' }, Series: { type: 'select' }, Objective: { type: 'select' }, Origin: { type: 'select' },
  Hook: { type: 'select' }, CTA: { type: 'select' }, 'Asset Source': { type: 'select' }, 'Label Check': { type: 'select' },
  Topic: { type: 'rich_text' }, Sources: { type: 'rich_text' }, People: { type: 'multi_select' },
};

/* ── reading the folder ────────────────────────────────────── */
{
  const post = readCarousel(carousel('2026-01-05-com-rotulos', { labels: LABELS }));
  t('labels.json wins over caption.txt', [post.type, post.labels.pillar], ['Carousel', 'Black Identity']);
  t('slides and caption', [post.pngs, post.caption], [['slide-01.png', 'slide-02.png'], 'Legenda.\n\n#Um #Dois #Tres']);
}
{
  const post = readCarousel(carousel('2026-01-05-antigo', { format: 'SINGLE', pillar: 'career-growth', blog: 'yes' }));
  t('older folder without labels.json', [post.type, post.labels.pillar, post.labels.series], ['Single', 'Career After 40', 'Blog-derived']);
  t('older folder: nothing else is invented', Object.keys(labelProperties(post.labels)), ['Pillar', 'Series']);
}
await throws('broken labels.json is an error, not a silent fallback',
  () => readCarousel(carousel('2026-01-05-quebrado', { labels: '{"pillar":' })), /labels\.json/);

/* ── label properties ──────────────────────────────────────── */
{
  const props = labelProperties(LABELS);
  t('selects', ['Pillar', 'Series', 'Objective', 'Origin', 'Hook', 'CTA', 'Asset Source', 'Label Check'].map((k) => option(props[k])),
    ['Black Identity', 'Cycling', 'Authority', 'Pipeline', 'Question', 'Save', 'Real photo', 'Suggested']);
  t('topic', plain(props.Topic), 'major-taylor');
  t('people', props.People.multi_select, [{ name: 'Major Taylor' }]);
  t('one source per line', plain(props.Sources), 'Campeão mundial em 1899 | https://example.org/a\nCorreu em Montreal | https://example.org/b');
}
{
  const props = labelProperties({ ...LABELS, pillar: null, topic: null, people: [], sources: [] });
  t('missing labels stay blank', ['Pillar', 'Topic', 'People', 'Sources'].filter((k) => k in props), []);
}
{
  const many = Array.from({ length: 40 }, (_, i) => ({ claim: `Afirmação ${i} ${'x'.repeat(80)}`, url: `https://example.org/${i}` }));
  t('long source lists are not cut', plain(labelProperties({ ...LABELS, sources: many }).Sources).split('\n').length, 40);
}

/* ── the database may lag behind the code ──────────────────── */
{
  const { Topic, ...withoutTopic } = FULL_SCHEMA;
  const got = knownProperties(labelProperties(LABELS), { ...withoutTopic, People: { type: 'rich_text' } });
  t('unknown or differently typed properties are skipped', got.skipped, ['Topic (does not exist)', 'People (is rich_text, not multi_select)']);
  t('the rest is kept', [option(got.properties.Pillar), 'Topic' in got.properties, 'People' in got.properties], ['Black Identity', false, false]);
}

/* ── the card ──────────────────────────────────────────────── */
{
  const post = readCarousel(path.join(root, '2026-01-05-com-rotulos'));
  const card = cardProperties('2026-01-05-com-rotulos', post, 'https://site.test');
  t('core fields', [option(card.Status), option(card.Type), card['Media URL'].url, card['Publish Date'].date.start],
    ['Draft', 'Carousel', 'https://site.test/social/2026-01-05-com-rotulos/slide-01.png', '2026-01-05']);
  const notes = plain(card.Notes);
  has('notes: how to approve', notes, /2 slides\. Para aprovar.*Approved For Publishing/);
  has('notes: unresolved warnings', notes, /Sem rótulo: Topic\./);
  has('notes: personal claims to confirm', notes, /pessoais.*confirme[^\n]*\n- Pedalei 100 km ontem/i);
  t('notes: no em dash', notes.includes('—'), false);
}

/* ── what the publisher reads back ─────────────────────────── */

// A property as Notion returns it: its type spelled out and the text in plain_text.
const stored = (properties) => Object.fromEntries(Object.entries(properties).map(([name, value]) => {
  const [type] = Object.keys(value);
  const content = Array.isArray(value[type]) && value[type][0]?.text
    ? value[type].map((x) => ({ ...x, plain_text: x.text.content })) : value[type];
  return [name, { type, [type]: content }];
}));
const pageOf = (labels, caption) => {
  const post = { type: 'Single', caption, pngs: ['slide-01.png'], labels };
  return { id: 'page-1', properties: stored({ ...cardProperties('2026-01-05-major-taylor', post, 'https://site.test'), ...labelProperties(labels) }) };
};
{
  const page = pageOf(LABELS, 'Major Taylor venceu o Mundial em 1899.\n\n#Um #Dois #Tres');
  const card = cardFromNotion(page);
  t('labels survive the round trip', [card.pillar, card.series, card.objective, card.origin, card.topic, card.people, card.date],
    ['Black Identity', 'Cycling', 'Authority', 'Pipeline', 'major-taylor', ['Major Taylor'], '2026-01-05']);
  t('sources survive the round trip', card.sources,
    [{ claim: 'Campeão mundial em 1899', url: 'https://example.org/a' }, { claim: 'Correu em Montreal', url: 'https://example.org/b' }]);
  t('a sourced card passes every check', runChecks(card, { now: new Date('2026-01-06') }).blocks, []);
  const check = createChecks({ queryCards: async () => [], mode: 'block', now: () => new Date('2026-01-06'), vocabulary: {}, log: () => {} });
  t('the publisher lets it through', await check({ page, caption: card.caption, name: 'x' }), { ok: true });
}
{
  const page = pageOf({ ...LABELS, objective: null, sources: [] }, 'Major Taylor venceu o Mundial em 1899.');
  t('a blank label and a missing source are caught', runChecks(cardFromNotion(page), { now: new Date('2026-01-06') }).blocks.map((b) => b.rule),
    ['label-objective', 'missing-source']);
}

/* ── the run ───────────────────────────────────────────────── */

function fakes({ existing = [], failOn = null, schema = FULL_SCHEMA } = {}) {
  const log = { created: [], staged: [], published: [], schemaReads: 0, handled: [], warnings: [], out: [] };
  return { log, deps: {
    carouselsDir: root, siteUrl: 'https://site.test',
    readSchema: async () => { log.schemaReads++; return schema; },
    alreadyQueued: async (id) => existing.includes(id),
    stage: async (id) => { if (id === failOn) throw new Error('git push falhou'); log.staged.push(id); },
    createCard: async (properties) => { log.created.push(properties); },
    markHandled: (id) => { log.handled.push(id); },
    log: (m) => log.out.push(m), warn: (m) => log.warnings.push(m),
  } };
}
const A = '2026-01-05-com-rotulos', B = '2026-01-05-antigo';
{
  const { log, deps } = fakes({ existing: [B] });
  await queuePending([A, B], deps);
  t('creates new cards, skips queued ones, marks both', [log.staged, log.created.length, log.handled], [[A], 1, [A, B]]);
  t('card carries the labels', option(log.created[0].Objective), 'Authority');
}
{
  const { log, deps } = fakes({ schema: { Pillar: { type: 'select' }, Series: { type: 'select' } } });
  await queuePending([A, B], deps);
  t('schema is read once', log.schemaReads, 1);
  t('missing properties do not stop the card', [log.created.length, 'Objective' in log.created[0]], [2, false]);
  has('missing properties are reported', log.warnings.join('\n'), /Objective \(does not exist\)/);
}
{
  const { log, deps } = fakes({ failOn: A });
  await throws('a failed card fails the run', () => queuePending([A, B], deps), /1 of 2.*com-rotulos.*git push falhou/);
  t('the others are still queued, the failed one is retried next time', [log.created.length, log.handled], [1, [B]]);
}
{
  const { log, deps } = fakes();
  await queuePending([A], { ...deps, dryRun: true });
  t('dry run changes nothing', [log.staged, log.created, log.handled], [[], [], []]);
  has('dry run shows the card', log.out.join('\n'), /"Objective": "Authority"/);
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
