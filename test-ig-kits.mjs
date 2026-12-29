/* Tests for the weekly kit run. Claude, Notion, the research and the ledger file are fakes
   or live in a temp folder. Importing the module must not start a run. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import {
  parseArgs, comingMonday, readPlan, weekSlots, openSlots, chooseIdeas, createLedger, runKits, failureLine, REEL_DAYS,
} from './ig-kits.mjs';
import { kitName } from './ig-kit-card.mjs';
import { sampleKit } from './ig-kit-fixture.mjs';
import { UTILITY_MODEL } from './claude-models.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const has = (name, text, re) => { const ok = re.test(text); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: ${re} not in "${String(text).slice(0, 500)}"`); };
const throws = (name, fn, re) => {
  try { fn(); fail++; console.log(`FAIL ${name}: did not throw`); }
  catch (e) { const ok = re.test(e.message); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: threw "${e.message}"`); }
};
const rejects = async (name, run, re) => {
  try { await run(); fail++; console.log(`FAIL ${name}: did not throw`); return null; }
  catch (e) { const ok = re.test(e.message); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: threw "${e.message}"`); return e; }
};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kits-'));
const write = (name, content) => { const file = path.join(tmp, name); fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content)); return file; };

const WEEK = '2030-01-07';   // a Monday
const NOW = new Date('2030-01-06T21:00:00Z');

/* ── arguments and dates ───────────────────────────────────── */

t('defaults', parseArgs([], NOW), { dryRun: false, count: 3, week: WEEK, ideaId: null });
t('all of them', parseArgs(['--dry-run', '--count', '1', '--week', '2030-01-16', '--idea', 'humor-1'], NOW), { dryRun: true, count: 1, week: '2030-01-14', ideaId: 'humor-1' });
throws('a typo must not turn a dry run into a real one', () => parseArgs(['--dryrun'], NOW), /--dryrun/);
for (const bad of [['--count', '0'], ['--count', '8'], ['--count', 'x'], ['--count'], ['--week', '07/01/2030'], ['--week', '2030-02-31'], ['--idea'], ['--idea', '--dry-run']]) throws(`refused: ${bad.join(' ')}`, () => parseArgs(bad, NOW), /--(count|week|idea)/);
t('Sunday night in São Paulo is already Monday in UTC', comingMonday(new Date('2030-01-07T01:00:00Z')), WEEK);
t('on a Monday the week is the one starting', comingMonday(new Date('2030-01-07T15:00:00Z')), WEEK);
t('from Tuesday on it is the next one', comingMonday(new Date('2030-01-08T15:00:00Z')), '2030-01-14');

/* ── the plan ──────────────────────────────────────────────── */

const slot = (day, kind, ideaId, objective = 'Discovery') => ({ id: `${day}-${kind}`, day, kind, ideaId, objective });
const plan = { version: 1, weeks: [{ start: WEEK, slots: [
  slot('2030-01-07', 'static', 'history-1', 'Authority'), slot('2030-01-08', 'reel', 'humor-1'), slot('2030-01-11', 'reel', 'tips-1', 'Conversion'), slot('2030-01-13', 'reel', 'advocacy-1'),
] }, { start: '2030-01-14', slots: [slot('2030-01-15', 'reel', 'humor-2')] }] };
{
  const got = readPlan(write('plan.json', plan), WEEK);
  t('only this week\'s Reels', got.slots.map((s) => [s.day, s.ideaId, s.objective]), [['2030-01-08', 'humor-1', 'Discovery'], ['2030-01-11', 'tips-1', 'Conversion'], ['2030-01-13', 'advocacy-1', 'Discovery']]);
  t('every planned idea is reserved, other days and weeks included', got.reserved, ['history-1', 'humor-1', 'tips-1', 'advocacy-1', 'humor-2']);
  t('nothing to report', got.note, null);
}
for (const [name, file, re] of [
  ['missing', path.join(tmp, 'nope.json'), /no plan/i], ['damaged', write('bad.json', '{"version":1,'), /unreadable/i], ['old', write('old.json', { version: 1, weeks: [{ start: '2029-12-31', slots: [] }] }), /2030-01-07/],
  ['another version', write('v2.json', { version: 2, weeks: plan.weeks }), /version/i], ['nonsense', write('null.json', 'null'), /version/i],
  ['bad slots', write('slots.json', { version: 1, weeks: [null, { start: WEEK, slots: [null, { kind: 'reel' }, slot('2030-02-01', 'reel', 'humor-1')] }] }), /2030-01-07/],
]) {
  const got = readPlan(file, WEEK);
  t(`${name} plan: no slots, no crash`, got.slots, []);
  has(`${name} plan: says so`, got.note, re);
}

t('ideas of weeks gone by are free again', readPlan(write('plan.json', plan), '2030-01-14').reserved, ['humor-2']);

/* ── which days still need a kit ───────────────────────────── */

const days = (slots) => slots.map((s) => [s.day, s.ideaId]);
t('no plan: Tuesday, Friday and Sunday', days(weekSlots(WEEK, 3, [])), [['2030-01-08', null], ['2030-01-11', null], ['2030-01-13', null]]);
t('a short plan is topped up', days(weekSlots(WEEK, 3, [slot('2030-01-09', 'reel', 'humor-1')])), [['2030-01-08', null], ['2030-01-09', 'humor-1'], ['2030-01-11', null]]);
t('--count 1 takes the first planned day', days(weekSlots(WEEK, 1, readPlan(write('p.json', plan), WEEK).slots)), [['2030-01-08', 'humor-1']]);
t('one Reel day constant', REEL_DAYS.length, 3);
const three = weekSlots(WEEK, 3, readPlan(write('p.json', plan), WEEK).slots);
t('made already: nothing left', openSlots(three, [{ ideaId: 'humor-1' }, { ideaId: 'tips-1' }, { ideaId: 'advocacy-1' }]), []);
t('one failed last time: only that one', days(openSlots(three, [{ ideaId: 'humor-1' }, { ideaId: 'advocacy-1' }])), [['2030-01-11', 'tips-1']]);
t('a stand-in idea holds its day', days(openSlots(three, [{ ideaId: 'gear-9', day: '2030-01-11' }])), [['2030-01-08', 'humor-1'], ['2030-01-13', 'advocacy-1']]);
t('two cards moved to the same day are still two kits', days(openSlots(weekSlots(WEEK, 3, []), [{ ideaId: 'x', day: '2030-01-08' }, { ideaId: 'y', day: '2030-01-08' }])), [['2030-01-13', null]]);
t('a card moved to another day still counts', openSlots(three, [{ ideaId: 'x', day: '2030-01-08' }, { ideaId: 'y', day: '2030-01-09' }, { ideaId: 'z', day: null }]).length, 0);

/* ── picking ideas ─────────────────────────────────────────── */

const idea = (id, over = {}) => ({ id, category: id.split('-')[0], idea: `Ideia ${id}`, pillar: 'Cycling', objective: 'Discovery', topic: id, people: [], ...over });
const bank = [idea('humor-1'), idea('humor-2'), idea('humor-3'), idea('tips-1', { objective: 'Authority' }), idea('gear-1'), idea('advocacy-1'), idea('community-1'),
  idea('history-1', { people: ['Major Taylor'] }), idea('mind-1')];
const choose = (over = {}) => chooseIdeas({ slots: weekSlots(WEEK, 3, []), bank, used: {}, reserved: [], existing: [], now: NOW, random: () => 0, warn: () => {}, ...over });
const kindOf = (id) => ({ humor: 'h', tips: 'l', gear: 'l', advocacy: 'r', community: 'p', history: 'p' })[id.split('-')[0]];
for (const r of [0, 0.3, 0.6, 0.99]) {
  const ids = choose({ random: () => r }).map((s) => s.idea.id);
  t(`three different kinds (${ids})`, [new Set(ids.map(kindOf)).size, ids.includes('mind-1')], [3, false]);
}
t('Discovery ideas go first', choose({ bank: [idea('tips-1', { objective: 'Authority' }), idea('gear-1')], slots: weekSlots(WEEK, 1, []) })[0].idea.id, 'gear-1');
t('a planned idea keeps its place and its goal', choose({ slots: three }).map((s) => [s.idea.id, s.objective]), [['humor-1', 'Discovery'], ['tips-1', 'Conversion'], ['advocacy-1', 'Discovery']]);
{
  const notes = [];
  const got = choose({ slots: three, used: { usedIds: ['tips-1'], picks: [{ id: 'tips-1', topic: 'tips-1', people: [], at: '2029-12-20T12:00:00Z' }] }, warn: (m) => notes.push(m) });
  t('planned but used meanwhile: another idea takes the day', [got.length, got[1].idea.id === 'tips-1', got[1].day], [3, false, '2030-01-11']);
  has('and the log says so', notes.join(), /tips-1/);
  t('the stand-in does not inherit the goal of the idea it replaces', got[1].objective, null);
  t('and is not one of the other kinds of the week', ['l', 'p'].includes(kindOf(got[1].idea.id)), true);
}
{
  const notes = [];
  const got = choose({ slots: weekSlots(WEEK, 1, [slot('2030-01-08', 'reel', 'gone-1')]), warn: (m) => notes.push(m) });
  t('planned idea no longer in the bank: another one', [Boolean(got[0].idea), /gone-1/.test(notes.join())], [true, true]);
}
t('never an idea the plan keeps for another day', choose({ reserved: bank.filter((i) => i.id !== 'gear-1' && i.id !== 'community-1').map((i) => i.id), slots: weekSlots(WEEK, 2, []) }).map((s) => s.idea.id).sort(), ['community-1', 'gear-1']);
t('the same person is not picked twice in a week', choose({ bank: [idea('history-1', { people: ['Major Taylor'] }), idea('history-2', { people: ['Major Taylor'] }), idea('history-3')], slots: weekSlots(WEEK, 2, []) }).map((s) => s.idea.id), ['history-1', 'history-3']);
t('kinds made in an earlier run count', kindOf(choose({ existing: [{ ideaId: 'humor-1' }, { ideaId: 'gear-1' }, { ideaId: 'advocacy-1' }], slots: weekSlots(WEEK, 1, []) })[0].idea.id), 'p');
{
  const notes = [];
  const all = bank.map((i, n) => ({ id: i.id, topic: i.topic, people: i.people, at: `2030-01-0${1 + (n % 5)}T12:00:00Z` }));
  t('everything used lately: the oldest, with a warning', [choose({ used: { picks: all }, slots: weekSlots(WEEK, 1, []), warn: (m) => notes.push(m) })[0].idea.id, notes.length], ['humor-1', 1]);
}
throws('an empty bank is an error', () => choose({ bank: [idea('mind-1')] }), /no idea/i);

/* ── the ledger ────────────────────────────────────────────── */
{
  const file = write('used.json', { usedIds: ['a-1'], recentTitles: ['t'], somethingNew: { x: 1 } });
  const ledger = createLedger(file);
  ledger.record(bank[0], NOW);
  t('idea dated, everything else kept', JSON.parse(fs.readFileSync(file, 'utf8')), { usedIds: ['a-1', 'humor-1'], recentTitles: ['t'], somethingNew: { x: 1 }, picks: [{ id: 'humor-1', topic: 'humor-1', people: [], at: NOW.toISOString() }] });
  t('no half-written file left behind', fs.readdirSync(tmp).filter((f) => f.startsWith('used.json')), ['used.json']);
  t('no ledger yet is an empty one', createLedger(path.join(tmp, 'new.json')).load(), { usedIds: [] });
  throws('a damaged ledger is not overwritten', () => createLedger(write('broken.json', '{"usedIds":[')).load(), /broken\.json/);
  throws('nor one that is not an object', () => createLedger(write('list.json', '[]')).load(), /list\.json/);
}

/* ── a whole run ───────────────────────────────────────────── */

const SCHEMA = Object.fromEntries(Object.entries({
  Name: 'title', Status: 'select', Type: 'select', Origin: 'select', Caption: 'rich_text', 'First Comment': 'rich_text', 'Publish Date': 'date', Notes: 'rich_text',
  Pillar: 'select', Series: 'select', Objective: 'select', Hook: 'select', CTA: 'select', 'Asset Source': 'select', 'Label Check': 'select', Topic: 'rich_text', People: 'multi_select', Sources: 'rich_text', 'Real Elements': 'multi_select',
}).map(([k, type]) => [k, { type }]));

function world({ failFor = [], claims = () => [], schema = SCHEMA, used = {}, planFile = write('plan.json', plan), kit = sampleKit, ...over } = {}) {
  const w = { cards: [], calls: [], logs: [], history: [], used, events: [], ...over };
  const client = { messages: { create: async (body) => {
    const prompt = body.messages[0].content;
    const kind = body.model === UTILITY_MODEL ? 'classify' : /You are the fact-checker/.test(prompt) ? 'check' : 'write';
    w.calls.push({ kind, prompt });
    const broken = failFor.find((id) => prompt.includes(`Ideia ${id}\n`));
    if (kind === 'write' && broken) throw new Error(`529 overloaded (${broken})`);
    const data = { classify: { kind: 'humor', query: '' }, check: { claims: claims(prompt) }, write: kit() }[kind];
    return { model: body.model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(data) }] };
  } } };
  const asPage = ({ properties }) => ({ created_time: NOW.toISOString(), properties: Object.fromEntries(Object.entries(properties).map(([k, v]) => {
    const [type] = Object.keys(v);
    return [k, { type, [type]: Array.isArray(v[type]) ? v[type].map((x) => ({ plain_text: x.text?.content })) : v[type] }];
  })) });
  w.deps = {
    client, bank, planFile,
    ledger: { load: () => w.used, record: (i) => { w.events.push(`ledger ${i.id}`); if (w.failLedger) throw new Error('disk full'); w.used = { ...w.used, picks: [...(w.used.picks ?? []), { id: i.id, topic: i.topic, people: i.people, at: NOW.toISOString() }] }; } },
    notion: {
      schema: async () => schema,
      cards: async (prefix) => w.cards.map(asPage).filter((p) => p.properties.Name.title[0].plain_text.startsWith(prefix)),
      request: async (method, url, body) => { if (w.failCreate) throw new Error('Notion 502'); w.cards.push(body); w.events.push(`card ${body.properties.Name.title[0].text.content}`); return { id: 'p' }; },
      databaseId: 'db',
    },
    hashtags: { load: () => w.history, save: (h) => { w.history = [...w.history, h]; } },
    research: async () => ({ success: false, error: 'offline' }), fetchPage: async () => 'texto',
    now: () => NOW, random: () => 0, log: (m) => w.logs.push(m), warn: (m) => w.logs.push(m),
  };
  w.run = (options = {}) => runKits(w.deps, { dryRun: false, count: 3, week: WEEK, ideaId: null, ...options });
  w.names = () => w.cards.map((c) => c.properties.Name.title[0].text.content);
  w.count = (kind) => w.calls.filter((c) => c.kind === kind).length;
  return w;
}
const field = (cardBody, name) => { const p = cardBody.properties[name]; return p?.select?.name ?? p?.date?.start ?? p?.rich_text?.map((x) => x.text.content).join(''); };

{
  const w = world();
  await w.run();
  t('three kits from the plan', w.names(), ['humor-1', 'tips-1', 'advocacy-1'].map((id) => kitName(WEEK, id)));
  t('one writing call each', [w.count('write'), w.count('check')], [3, 3]);
  t('each idea is recorded after its card, never before', w.events, ['humor-1', 'tips-1', 'advocacy-1'].flatMap((id) => [`card ${kitName(WEEK, id)}`, `ledger ${id}`]));
  t('labels and day', ['Publish Date', 'Origin', 'Asset Source', 'Objective', 'Pillar', 'Series', 'Hook', 'CTA', 'Topic'].map((f) => field(w.cards[1], f)), ['2030-01-11', 'Kit', 'Real video', 'Conversion', 'Cycling', 'Cycling', 'Joke', 'Share', 'tips-1']);
  const tags = w.cards.map((c) => field(c, 'Caption').split('\n').at(-1));
  t('hashtags: different every time, five at most', [new Set(tags).size, tags.every((x) => x.split(' ').length >= 3 && x.split(' ').length <= 5)], [3, true]);
  t('and remembered for the next posts', w.history.map((h) => h.id), w.names());

  await w.run();
  t('second run: nothing new, no Claude call', [w.cards.length, w.count('write'), w.events.length], [3, 3, 6]);
  has('and says so', w.logs.join('\n'), /nothing to do/i);
}
{
  const w = world({ planFile: path.join(tmp, 'nope.json') });
  await w.run();
  t('no plan: still three kits', w.cards.length, 3);
  has('and the log says why it chose', w.logs.join('\n'), /no plan/i);
  await w.run();
  t('second run without a plan: nothing new', [w.cards.length, w.count('write')], [3, 3]);
}
{
  const w = world({ failFor: ['tips-1'] });
  const err = await rejects('one bad idea: the run fails and names it', w.run, /1 of 3.*tips-1.*529 overloaded/s);
  t('the others got their card', w.names(), ['humor-1', 'advocacy-1'].map((id) => kitName(WEEK, id)));
  t('the failed idea is not spent', w.events.some((e) => e === 'ledger tips-1'), false);
  t('one line for stderr', err.message.includes('\n'), false);
  const again = world({ cards: w.cards, used: w.used });
  await again.run();
  t('running again makes only the missing one', again.names().at(-1), kitName(WEEK, 'tips-1'));
  t('with one writing call', again.count('write'), 1);
}
{
  const invented = [{ target: 'slides', text: 'Pneu mata 30% dos ciclistas', kind: 'public', supported: false, sourceId: '', problem: 'Nenhuma fonte.' }];
  const w = world({ claims: (prompt) => (prompt.includes('Ideia humor-1\n') ? invented : []) });
  await rejects('a claim nobody can source: no kit', w.run, /1 of 3.*humor-1.*30% dos ciclistas/s);
  t('no card, not spent', [w.names().includes(kitName(WEEK, 'humor-1')), w.events.includes('ledger humor-1')], [false, false]);
  has('the writer was told what to fix', w.calls.filter((c) => c.kind === 'write')[1].prompt, /CORRECTION[\s\S]*Nenhuma fonte/);
}
{
  const w = world({ failCreate: true });
  await rejects('Notion down while creating: fails', w.run, /3 of 3.*Notion 502/s);
  t('nothing spent', [w.events, w.history], [[], []]);
}
{
  const w = world({ failLedger: true });
  await rejects('card made but not recorded: fails and says so', () => w.run({ count: 1 }), /humor-1.*card was created.*disk full/s);
  w.failLedger = false;
  await w.run({ count: 1 });
  t('the next run records it, without a second card', [w.cards.length, w.events.at(-1), w.count('write')], [1, 'ledger humor-1', 1]);
}
{
  const { 'First Comment': _, ...schema } = SCHEMA;
  const w = world({ schema });
  await rejects('a missing column stops the run', w.run, /First Comment/);
  t('before any money is spent', w.calls.length, 0);
}
{
  const ticked = (w) => w.cards[0].properties['Real Elements']?.multi_select.map((x) => x.name);
  const filmed = () => sampleKit({ onCamera: { face: true, voice: true, place: false } });
  const w = world({ kit: filmed });
  await w.run({ count: 1 });
  t('the card already says what the plan shows', ticked(w), ['Face', 'Voice', 'Real photo or video', 'Humor']);
  has('and asks to correct it if the video came out different', JSON.stringify(w.cards[0].children), /corrija o campo Real Elements/);
  const before = world({ kit: filmed });
  before.deps.now = () => new Date('2027-01-03T21:00:00Z');
  await before.run({ count: 1 });
  t('not in the kits of 3 January', [before.cards.length, ticked(before), /onCamera/.test(before.calls.find((c) => c.kind === 'write').prompt)], [1, undefined, false]);
}
{
  const w = world();
  await w.run({ dryRun: true });
  t('dry run: Claude yes, writes no', [w.count('write'), w.cards, w.events, w.history], [3, [], [], []]);
  has('prints each kit as he will read it', w.logs.join('\n'), /Gancho: escolha um[\s\S]*Cenas para gravar[\s\S]*\[ \] [\s\S]*Como postar/);
}
{
  const w = world();
  await w.run({ ideaId: 'community-1' });
  t('--idea: just that one, on the first Reel day', [w.names(), field(w.cards[0], 'Publish Date')], [[kitName(WEEK, 'community-1')], '2030-01-08']);
  await w.run({ ideaId: 'community-1' });
  t('--idea twice: one card', w.cards.length, 1);
  await w.run({ ideaId: 'tips-1' });
  t('--idea that is planned: its own day', field(w.cards[1], 'Publish Date'), '2030-01-11');
  await rejects('--idea that does not exist', () => w.run({ ideaId: 'nope-1' }), /nope-1/);
}
{
  const w = world({ claims: () => [{ target: 'caption', text: 'Você pedala cedo', kind: 'personal', supported: true, sourceId: '', problem: '' }], kit: () => sampleKit({ caption: 'Aprendi do jeito difícil. 90% dos ciclistas esquecem a câmara reserva.', cta: 'None' }) });
  await w.run({ count: 1 });
  const body = JSON.stringify(w.cards[0].children);
  for (const [what, re] of [['personal claims', /Você pedala cedo/], ['an overused opening', /muito repetida/], ['what the publish checks would refuse', /afirmação verificável sem fonte/]]) has(`the card warns about ${what}`, body, re);
}

{
  const w = world({ failLedger: true });
  await rejects('card without a ledger entry', () => w.run({ count: 1 }), /not recorded/);
  w.failLedger = false;
  await w.run({ dryRun: true, count: 1 });
  t('dry run leaves the ledger alone even then', w.events.filter((e) => e.startsWith('ledger')).length, 1);
}
{
  // Another run makes the same card while Claude is writing this one.
  const w = world();
  const { cards } = w.deps.notion;
  w.deps.notion.cards = async (prefix) => (w.count('write') && prefix === kitName(WEEK, 'humor-1') ? [{ properties: { Name: { type: 'title', title: [{ plain_text: prefix }] } } }] : cards(prefix));
  await w.run({ count: 1 });
  t('card made meanwhile by another run: no second one', [w.cards, w.events], [[], []]);
}
{
  const w = world({ planFile: write('gaps.json', { version: 1, weeks: [{ start: WEEK, slots: [slot('2030-01-08', 'reel', 'gone-1'), ...['humor-1', 'humor-2', 'humor-3', 'tips-1', 'advocacy-1', 'community-1', 'history-1'].map((id) => slot('2030-01-07', 'static', id))] }] }) });
  await w.run({ count: 1 });
  t('a stand-in is never an idea the plan keeps for another day', w.names(), [kitName(WEEK, 'gear-1')]);
  const checked = w.calls.find((c) => c.kind === 'check').prompt;
  t('the checker reads the hooks, the texts, the caption and the first comment', [sampleKit().hooks[2].words, sampleKit().texts[3].words, 'Tem o sádico', sampleKit().firstComment].map((x) => checked.includes(x)), [true, true, true, true]);
}

{
  // Two cards about the same person; only the first reached the ledger.
  const twins = [idea('history-1', { people: ['Major Taylor'] }), idea('history-2', { people: ['Major Taylor'] })];
  const w = world({ cards: twins.map((i, n) => ({ properties: { Name: { title: [{ text: { content: kitName(WEEK, i.id) } }] }, 'Publish Date': { date: { start: `2030-01-${n ? '11' : '08'}` } } } })),
    used: { usedIds: ['history-2'], picks: [{ id: 'history-2', topic: null, people: [], at: '2029-06-01T12:00:00Z' }, { id: 'history-1', topic: null, people: ['Major Taylor'], at: NOW.toISOString() }] } });
  w.deps.bank = twins;
  await w.run({ count: 2 });
  t('the missing one is recorded, whatever else was used', w.events, ['ledger history-2']);
  await w.run({ count: 2 });
  t('once', w.events.length, 1);
}

/* ── the command itself ────────────────────────────────────── */
{
  // A bad argument, because anything else would start a real run where a .env exists.
  const { status, stderr } = spawnSync(process.execPath, ['ig-kits.mjs', '--dryrun'], { cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8' });
  t('one line per failure', failureLine(new Error('a\n<<<<<<< b\nc')), 'Failed: a <<<<<<< b c');
  t('exit code 1 and a clear line', [status, /^Failed: unknown argument --dryrun$/m.test(stderr)], [1, true]);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
