/* Tests for the Notion card of a Reel kit and for finding the kit behind a post Jorge
   published himself. Nothing here touches the network. */
import { kitName, kitProperties, kitBlocks, kitText, createKitCard, matchKit, missingColumns } from './ig-kit-card.mjs';
import { sampleKit } from './ig-kit-fixture.mjs';
import { runPublisher } from './publish-approved.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const has = (name, text, re) => { const ok = re.test(text); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: ${re} not in "${String(text).slice(0, 600)}"`); };

const labels = {
  pillar: 'Cycling', series: 'Cycling', objective: 'Discovery', origin: 'Kit', hook: 'Joke', cta: 'Share', assetSource: 'Real video',
  topic: 'pneu-furado', people: [], sources: [{ claim: 'O pneu existe desde 1888', url: 'https://example.org/pneu' }], labelCheck: 'Suggested',
  personalClaims: [], warnings: [],
};
const entry = (over = {}) => ({
  name: 'kit-2030-01-07-humor-17', day: '2030-01-08', kit: sampleKit(),
  caption: `${sampleKit().caption}\n\n#PneuFurado #JorgeBernardo`, labels, ...over,
});

/* ── properties ────────────────────────────────────────────── */

const props = kitProperties(entry());
const plain = (p) => (p.title ?? p.rich_text)?.map((x) => x.text.content).join('') ?? p.select?.name ?? p.date?.start;
t('name', kitName('2030-01-07', 'humor-17'), 'kit-2030-01-07-humor-17');
t('what the card says', Object.fromEntries(['Name', 'Status', 'Type', 'Origin', 'Asset Source', 'Publish Date', 'Pillar', 'Series', 'Objective', 'Hook', 'CTA', 'Topic', 'Label Check'].map((k) => [k, plain(props[k])])), {
  Name: 'kit-2030-01-07-humor-17', Status: 'Draft', Type: 'Reel', Origin: 'Kit', 'Asset Source': 'Real video', 'Publish Date': '2030-01-08',
  Pillar: 'Cycling', Series: 'Cycling', Objective: 'Discovery', Hook: 'Joke', CTA: 'Share', Topic: 'pneu-furado', 'Label Check': 'Suggested',
});
t('caption with its hashtags', plain(props.Caption), entry().caption);
t('first comment', plain(props['First Comment']), sampleKit().firstComment);
t('sources in the format the checks read', plain(props.Sources), 'O pneu existe desde 1888 | https://example.org/pneu');
t('no video yet, so no media fields', ['Media URL', 'Preview'].filter((k) => k in props), []);
t('notes are one short line', [plain(props.Notes).includes('\n'), plain(props.Notes).length < 160], [false, true]);
t('a label nobody could fill stays blank', 'Objective' in kitProperties(entry({ labels: { ...labels, objective: null } })), false);

const schema = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, { type: Object.keys(v)[0] }]));
t('database has every column', missingColumns(schema), []);
const { 'First Comment': _, ...without } = schema;
t('a missing column is named', missingColumns(without), ['First Comment (rich_text)']);
t('and so is one of the wrong type', missingColumns({ ...schema, Notes: { type: 'select' } }), ['Notes (rich_text)']);

/* ── page body ─────────────────────────────────────────────── */

const blocks = kitBlocks(entry());
const say = (b) => b[b.type].rich_text.map((r) => r.text.content).join('');
const under = (title, list = blocks) => {
  const start = list.findIndex((b) => b.type === 'heading_2' && title.test(say(b)));
  const rest = list.slice(start + 1);
  const end = rest.findIndex((b) => b.type === 'heading_2');
  return start < 0 ? [] : rest.slice(0, end < 0 ? undefined : end);
};
t('sections in the order he works', blocks.filter((b) => b.type === 'heading_2').map(say), ['Gancho: escolha um', 'Texto na tela', 'Cenas para gravar', 'Som', 'Como entregar']);
has('length and day on top', say(blocks[0]), /24 segundos.*terça-feira, 8 de janeiro/);
has('the recommended hook comes first and says why', under(/^Gancho/).map(say).join('\n'), /^Ele sabia que ia chover\.[\s\S]*recomendado[\s\S]*A cena já é a piada[\s\S]*Tipos de pneu furado[\s\S]*Qual desses já te pegou\?/);
has('text by the second, the hook included', under(/^Texto/).map(say).join('\n'), /^0 a 2 s[\s\S]*2 a 7 s[\s\S]*O da garagem[\s\S]*18 a 24 s/);
const todo = under(/^Cenas/);
t('every shot is a checkbox, unchecked', todo.map((b) => [b.type, b.to_do?.checked]), sampleKit().shots.map(() => ['to_do', false]));
has('each says where the phone is and whether it can be skipped', say(todo.at(-1)), /Opcional[\s\S]*preso na bike/);
const shuffled = sampleKit({ shots: [sampleKit().shots.at(-1), ...sampleKit().shots.slice(0, -1)] });
t('shots stay in the order of the Reel', under(/^Cenas/, kitBlocks(entry({ kit: shuffled }))).map(say)[0].includes('Opcional'), true);
t('two lines on how to deliver', under(/^Como/).length, 2);
has('either way is explained', under(/^Como/).map(say).join('\n'), /Postar você mesmo[\s\S]*Deixar com o pipeline/);

const trending = kitBlocks(entry({ kit: sampleKit({ sound: { kind: 'trending', why: 'A piada é o refrão.' } }) }));
has('trending audio', under(/^Som/, trending).map(say).join(), /áudio em alta[\s\S]*A piada é o refrão/);
has('trending audio can only go out from the phone', under(/^Como/, trending).map(say).join('\n'), /Postar você mesmo[\s\S]*não consegue/);

t('nothing to confirm: no such section', under(/^Confira/), []);
const doubtful = kitBlocks(entry({ labels: { ...labels, warnings: ['Sem rótulo: Objective.'], personalClaims: ['Você pedala de madrugada'] } }));
has('doubts are listed before anything else', doubtful.filter((b) => b.type === 'heading_2').map(say)[0], /^Confira/);
has('with what to confirm', under(/^Confira/, doubtful).map(say).join('\n'), /Objective[\s\S]*Você pedala de madrugada/);

const shown = kitText(props, blocks);
has('dry run shows the card as he will read it', shown, /kit-2030-01-07-humor-17[\s\S]*\[ \] [\s\S]*Caption[\s\S]*#PneuFurado[\s\S]*First Comment/);
t('no em dash anywhere', /[\u2014\u2015]/.test(shown), false);

/* ── the one write ─────────────────────────────────────────── */
{
  const calls = [];
  await createKitCard(entry(), { databaseId: 'db1', schema: { ...schema, Topic: undefined }, request: async (...args) => { calls.push(args); return { id: 'p1' }; }, warn: (m) => calls.push(m) });
  const [warning, [method, path, body]] = calls;
  t('one page in the right database', [calls.length, method, path, body.parent], [2, 'POST', '/pages', { database_id: 'db1' }]);
  t('with its body', body.children.length, blocks.length);
  t('a label without a column does not cost the card', ['Topic' in body.properties, /Topic/.test(warning)], [false, true]);
}

/* ── the kit behind a post ─────────────────────────────────── */

const asPage = (properties, over = {}) => ({
  id: 'page', created_time: '2030-01-06T21:00:00.000Z', ...over,
  properties: Object.fromEntries(Object.entries(properties).map(([name, value]) => {
    const [type] = Object.keys(value);
    const content = Array.isArray(value[type]) ? value[type].map((x) => ({ ...x, plain_text: x.text?.content })) : value[type];
    return [name, { type, [type]: content }];
  })),
});
const card = (caption, over = {}, properties = {}) => asPage({ ...kitProperties(entry({ caption })), ...properties }, over);
const other = 'Respeitar o ciclista é simples. Um metro e meio de distância, paciência na subida e ninguém perde o dia por isso.\n\n#Respeito';
const cards = [card(entry().caption, { id: 'A' }), card(other, { id: 'B' })];
const post = (caption, publishedAt = '2030-01-08T12:00:00+0000') => ({ caption, publishedAt });
const found = (p, list = cards) => matchKit(p, list)?.id ?? null;

t('same caption', found(post(entry().caption)), 'A');
t('spaces, case, accents and hashtags do not matter', found(post(`${sampleKit().caption.toUpperCase().replace(/\n+/g, '\n')} #outra #coisa`)), 'A');
t('a few words changed', found(post(sampleKit().caption.replace('de madrugada', 'na madrugada').replace('Manda pra quem', 'Marca aquele amigo que'))), 'A');
t('a line added at the end', found(post(`${sampleKit().caption}\n\nBora pedalar!`)), 'A');
t('another post', found(post('Treino de hoje feito. Cada quilômetro conta e o café da volta também conta, principalmente o café.')), null);
t('half rewritten is no longer the same', found(post(`${sampleKit().caption.slice(0, 60)} e o resto da legenda é outra história, sobre freio, corrente e a oficina do bairro onde tudo se resolve.`)), null);
t('no caption', [found(post('')), found(post(null)), found(post('#PneuFurado'))], [null, null, null]);
t('short captions must be equal', [found(post('Bom pedal'), [card('Bom pedal!', { id: 'C' })]), found(post('Pedal bom hoje cedo'), [card('Pedal bom hoje tarde', { id: 'C' })])], ['C', null]);
t('two kits that fit equally: neither', found(post(entry().caption), [...cards, card(entry().caption, { id: 'D' })]), null);
t('the closer of two wins', found(post(sampleKit().caption), [card(sampleKit().caption.replace('de madrugada', 'na madrugada').replace('sádico', 'cruel').replace('discreto', 'quieto'), { id: 'D' }), ...cards]), 'A');
t('kit from 61 days before the post', found(post(entry().caption, '2030-03-08T21:30:00+0000')), null);
t('kit from 59 days before the post', found(post(entry().caption, '2030-03-06T21:00:00+0000')), 'A');
t('a post older than the kit cannot come from it', found(post(entry().caption, '2030-01-05T12:00:00+0000')), null);
t('a post without a date is not matched', found(post(entry().caption, null)), null);
t('only kits', found(post(entry().caption), [card(entry().caption, {}, { Origin: { select: { name: 'Pipeline' } } })]), null);
t('a kit already tied to a post is taken', found(post(entry().caption), [card(entry().caption, {}, { 'IG Media ID': { rich_text: [{ text: { content: '179' } }] } })]), null);
t('no kits', found(post(entry().caption), []), null);

/* ── approved before the video exists ──────────────────────── */
{
  const page = asPage({ ...props, Status: { select: { name: 'Approved For Publishing' } } });
  const updates = [], asked = [];
  const nothing = (name) => async () => { asked.push(name); throw new Error(`${name} must not be called`); };
  const { code } = await runPublisher({
    notion: { query: async () => [page], get: async () => page, update: async (id, p) => { updates.push(p); } },
    graph: { newestMedia: async () => [], assertReachable: nothing('assertReachable'), createContainer: nothing('createContainer'), publish: nothing('publish'), containerStatus: nothing('containerStatus') },
    clock: { now: () => new Date('2030-01-08T12:00:00Z'), sleep: async () => {} },
    attempts: { list: () => [], save: () => {}, remove: () => {} },
    files: { slides: () => null, captionFile: () => '' },
    checks: async () => ({ ok: true }), log: { info: () => {}, error: () => {} },
  });
  t('publisher: the card goes to Needs Edit and Instagram is never asked', [updates.map((u) => u.Status?.select.name), asked, code], [['Needs Edit'], [], 1]);
  has('publisher: the reason is on the card', updates[0].Notes.rich_text.map((x) => x.text.content).join(''), /Media URL/);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
