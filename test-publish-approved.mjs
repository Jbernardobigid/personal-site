/* Tests for the Instagram approval poller and the publishing primitives it uses.
   Notion, Instagram, the clock and the attempts file are all fakes passed in, so
   nothing here touches the network. Importing the modules must not poll or publish. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  chooseCaption, isSafeCardId, runPublisher, runPrePublishChecks, saoPauloDate,
  minGapHours, MIN_GAP_HOURS,
} from './publish-approved.mjs';
import { createAttemptStore, withPublishLock } from './publish-attempts.mjs';
import { cmdStage, cmdPublishReel, cmdPublishCarousel, readCaption, requireEnv, graphCall, isDefiniteRejection, instagramClient, waitForContainer } from './post-to-instagram.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const throws = (name, fn, re) => {
  try { fn(); fail++; console.log(`FAIL ${name}: did not throw`); }
  catch (e) { const ok = re.test(e.message); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: threw "${e.message}"`); }
};
const rejects = async (name, fn, re) => {
  try { await fn(); fail++; console.log(`FAIL ${name}: did not throw`); }
  catch (e) { const ok = re.test(e.message); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: threw "${e.message}"`); }
};

/* ── captions and ids ──────────────────────────────────────── */

t('edited card wins over the staged file', chooseCaption('Legenda revisada no Notion.', 'Legenda original.'), 'Legenda revisada no Notion.');
t('unedited card publishes the same text', chooseCaption('Legenda original.', 'Legenda original.'), 'Legenda original.');
t('card whitespace trimmed', chooseCaption('  Legenda.\n\n', 'x'), 'Legenda.');
t('empty card falls back to the file', chooseCaption('', 'Legenda original.'), 'Legenda original.');
t('missing card caption falls back to the file', chooseCaption(undefined, 'Legenda original.'), 'Legenda original.');
t('card alone is enough when the file is gone', chooseCaption('Só no card.', ''), 'Só no card.');
throws('no caption anywhere is an error, not an empty post', () => chooseCaption('', ''), /caption/i);

/* Cards queued before the fix were written with richText(), which cut at 2000 chars.
   Publishing that card would silently drop the end of a long caption. */
const long = `${'a'.repeat(1990)} final da legenda com as hashtags #ciclismo #gravel`;
t('fixture is over the Notion limit', long.length > 2000, true);
t('legacy truncated card: the full file caption is used', chooseCaption(long.slice(0, 2000), long), long);
t('legacy truncation ending in a space still detected', chooseCaption(`${'a'.repeat(1999)} `, `${'a'.repeat(1999)} resto`), `${'a'.repeat(1999)} resto`);
const editedLong = `EDITADO ${'a'.repeat(1992)}`;   // 2000 chars, but not the file's first 2000
t('long card that was edited is NOT replaced by the file', chooseCaption(editedLong, long) === editedLong, true);
t('full-length card (longText) is used whole', chooseCaption(long, long), long);
t('short card that happens to prefix the file is still the card', chooseCaption('Legenda', 'Legenda original.'), 'Legenda');

/* The card title becomes social/<id>: it must not be able to leave that folder. */
t('id: real staged folder name', isSafeCardId('2026-11-13-photo-day_single.v2'), true);
for (const bad of ['../../.env', '..', 'a/b', 'a\\b', 'C:x', '', 'com espaço', undefined]) {
  t(`id refused: ${JSON.stringify(bad)}`, isSafeCardId(bad), false);
}

/* ── small rules ───────────────────────────────────────────── */

t('São Paulo date late at night is still the local day', saoPauloDate(new Date('2030-03-11T01:30:00Z')), '2030-03-10');
t('São Paulo date at midday', saoPauloDate(new Date('2030-03-11T15:00:00Z')), '2030-03-11');
t('default gap is 3 hours', [MIN_GAP_HOURS, minGapHours({})], [3, 3]);
t('gap override', minGapHours({ IG_MIN_GAP_HOURS: '5' }), 5);
t('gap override of zero is allowed', minGapHours({ IG_MIN_GAP_HOURS: '0' }), 0);
throws('garbage gap fails loudly', () => minGapHours({ IG_MIN_GAP_HOURS: 'três' }), /IG_MIN_GAP_HOURS/);
throws('negative gap fails loudly', () => minGapHours({ IG_MIN_GAP_HOURS: '-1' }), /IG_MIN_GAP_HOURS/);
t('default hook lets every card through', await runPrePublishChecks({}), { ok: true });

/* ── library functions throw instead of exiting ────────────── */

delete process.env.INSTAGRAM_ACCESS_TOKEN;
delete process.env.INSTAGRAM_USER_ID;
throws('requireEnv throws', () => requireEnv(), /Missing INSTAGRAM_ACCESS_TOKEN/);
throws('cmdStage throws on a missing folder', () => cmdStage('carousels/does-not-exist'), /not found/);
throws('readCaption throws on a missing file', () => readCaption(path.join(os.tmpdir(), 'no-such-dir-ig')), /Caption file not found/);
await rejects('cmdPublishReel throws', () => cmdPublishReel({ videoUrl: 'https://example.com/a.mp4' }), /Missing INSTAGRAM/);
await rejects('cmdPublishCarousel throws', () => cmdPublishCarousel('x'), /Missing INSTAGRAM/);

/* ── which publish errors prove nothing went out ───────────── */

const realFetch = globalThis.fetch;
const graphError = async (fakeFetch) => {
  globalThis.fetch = fakeFetch;
  try { await graphCall('POST', '/1/media_publish', {}); return null; }
  catch (e) { return e; }
  finally { globalThis.fetch = realFetch; }
};
const reply = (status, body) => async () => ({ ok: status < 400, status, json: async () => body });
const verdict = async (f) => isDefiniteRejection(await graphError(f));

t('4xx with a Graph error is a definite no', await verdict(reply(400, { error: { type: 'OAuthException', message: 'bad', code: 100 } })), true);
t('5xx is unknown', await verdict(reply(500, { error: { type: 'x', message: 'y', code: 100 } })), false);
t('transient error is unknown', await verdict(reply(400, { error: { type: 'x', message: 'y', code: 100, is_transient: true } })), false);
t('Graph code 2 is unknown', await verdict(reply(400, { error: { type: 'x', message: 'y', code: 2 } })), false);
t('network failure is unknown', await verdict(async () => { throw new Error('socket hang up'); }), false);
t('unreadable reply is unknown', await verdict(async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } })), false);
t('4xx unreadable reply is unknown', await verdict(async () => ({ ok: false, status: 400, json: async () => { throw new SyntaxError('bad json'); } })), false);

/* ── attempts file ─────────────────────────────────────────── */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-attempts-'));
const file = path.join(tmp, 'deeper', 'publish-attempts.json');
const store = createAttemptStore(file);
t('store: missing file is empty', store.list(), []);
t('store: reading creates nothing', fs.existsSync(path.dirname(file)), false);
store.save({ cardId: 'a', containerId: 'c1' });
store.save({ cardId: 'b', containerId: 'c2' });
store.save({ cardId: 'a', containerId: 'c3' });
t('store: saved and replaced by card', createAttemptStore(file).list().map((r) => r.containerId).sort(), ['c2', 'c3']);
store.remove('a');
t('store: removed', store.list().map((r) => r.cardId), ['b']);
fs.writeFileSync(file, '{ broken');
throws('store: a corrupted file is an error, never an empty list', () => store.list(), /publish-attempts/);
fs.rmSync(tmp, { recursive: true, force: true });

/* ── fakes for the poller ──────────────────────────────────── */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse('2030-03-10T15:00:00Z');
const rich = (text) => ({ rich_text: text ? [{ plain_text: text }] : [] });
const asRead = (value) => (value.rich_text
  ? { rich_text: value.rich_text.map((x) => ({ plain_text: x.text.content })) }
  : value);

function card(id, { created = 1, status = 'Approved For Publishing', type = 'Carousel', name = id, caption = `Legenda ${id}`, extra = {} } = {}) {
  return {
    id,
    created_time: new Date(START - (100 - created) * HOUR).toISOString(),
    properties: {
      Name: { type: 'title', title: [{ plain_text: name }] },
      Status: { select: { name: status } },
      Type: { select: { name: type } },
      Caption: rich(caption),
      Notes: rich(''),
      'Media URL': { url: type === 'Reel' ? `https://example.com/${id}.mp4` : null },
      ...extra,
    },
  };
}

/** A whole fake world: Notion pages, the Instagram profile, a clock and the attempts. */
function world(cards, opts = {}) {
  const pages = new Map(cards.map((c) => [c.id, c]));
  let time = START;
  let records = [];
  const w = {
    writes: [], published: [], containers: [], logs: [], errors: [],
    profile: [{ id: 'old', timestamp: '2030-03-09T12:00:00+0000', caption: 'antigo' }],
    status: () => 'FINISHED',
    failCreate: null, failPublish: null, liveOnFail: false, failList: null,
    failUpdate: () => null,
    pages, ...opts,
  };
  const clock = { now: () => new Date(time), sleep: async (ms) => { time += ms; } };
  const goLive = (caption) => {
    const id = `media-${w.published.length + 1}`;
    w.published.push(id);
    w.profile.unshift({ id, timestamp: new Date(time).toISOString().replace('.000Z', '+0000'), caption });
    return id;
  };
  w.deps = {
    clock,
    gapHours: 3,
    notion: {
      query: async () => [...pages.values()].filter((p) => p.properties.Status.select.name === 'Approved For Publishing').reverse(),
      get: async (id) => pages.get(id) || null,
      update: async (id, props) => {
        const error = w.failUpdate(props);
        if (error) throw new Error(error);
        w.writes.push({ id, props });
        const page = pages.get(id);
        const properties = { ...page.properties };
        for (const [k, v] of Object.entries(props)) properties[k] = asRead(v);
        pages.set(id, { ...page, properties });
      },
    },
    graph: {
      newestMedia: async (limit) => {
        if (w.failList) throw new Error(w.failList);
        return w.profile.slice(0, limit);
      },
      assertReachable: async (url) => { if (w.siteDown) throw w.siteDown; if (w.unreachable) throw new Error(`Media URL not reachable: ${url}`); },
      createContainer: async (spec) => {
        if (w.failCreate) throw w.failCreate instanceof Error ? w.failCreate : new Error(w.failCreate);
        w.containers.push({ id: `cont-${w.containers.length + 1}`, ...spec });
        return w.containers.at(-1).id;
      },
      containerStatus: async (id) => {
        const code = w.status(id);
        if (code instanceof Error) throw code;
        return { status_code: code, status: `status ${code}` };
      },
      publish: async (containerId) => {
        const { caption } = w.containers.find((c) => c.id === containerId);
        if (w.failPublish) {
          if (w.liveOnFail) goLive(caption);
          throw w.failPublish;
        }
        return goLive(caption);
      },
    },
    files: {
      slides: (name) => (name.startsWith('missing') ? null : [`https://example.com/social/${name}/1.png`]),
      captionFile: () => '',
    },
    attempts: {
      list: () => records.map((r) => ({ ...r })),
      save: (r) => { records = [...records.filter((x) => x.cardId !== r.cardId), { ...r }]; },
      remove: (id) => { records = records.filter((x) => x.cardId !== id); },
    },
    log: { info: (m) => w.logs.push(m), error: (m) => w.errors.push(m) },
  };
  w.run = (extra = {}) => runPublisher({ ...w.deps, ...extra });
  w.later = (ms) => { time += ms; };
  w.records = () => records;
  w.status_ = (id) => pages.get(id).properties.Status.select.name;
  w.notes = (id) => pages.get(id).properties.Notes.rich_text.map((x) => x.plain_text).join('');
  w.statusWrites = () => w.writes.filter((x) => x.props.Status).map((x) => `${x.id}:${x.props.Status.select.name}`);
  return w;
}
const definite = (msg) => Object.assign(new Error(msg), { status: 400, graphError: { code: 100 } });
const timeout = () => Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' });

/* ── one card per run, oldest first ────────────────────────── */
{
  const w = world([card('newer', { created: 5 }), card('older', { created: 2 }), card('li', { created: 1, type: 'LinkedIn' })]);
  const r = await w.run();
  t('oldest approved card goes first, LinkedIn excluded', [r.code, w.statusWrites()], [0, ['older:Produced', 'older:Published']]);
  t('only one post per run', w.published.length, 1);
  t('media id recorded', w.pages.get('older').properties['IG Media ID'].rich_text[0].plain_text, 'media-1');
  t('publish date recorded', w.pages.get('older').properties['Publish Date'].date.start, '2030-03-10');
  t('Origin not invented when the card lacks the property', 'Origin' in w.writes.at(-1).props, false);
  t('nothing left in the attempts file', w.records(), []);
  const again = await w.run();
  t('next run is held back by the gap', [again.code, w.published.length, w.status_('newer')], [0, 1, 'Approved For Publishing']);
  t('and says why', /3 h/.test(w.logs.join('\n')), true);
  w.later(3 * HOUR);
  await w.run();
  t('after the gap the next card goes', [w.published.length, w.status_('newer')], [2, 'Published']);
}
{
  const w = world([card('a', { extra: { Origin: { select: null } } })]);
  await w.run();
  t('Origin set to Pipeline when the property exists', w.pages.get('a').properties.Origin.select.name, 'Pipeline');
  const kit = world([card('a', { extra: { Origin: { select: { name: 'Kit' } } } })]);
  await kit.run();
  t('an Origin already chosen is kept', kit.pages.get('a').properties.Origin.select.name, 'Kit');
}
{
  const w = world([card('a')]);
  w.later(11 * HOUR);   // 02:00Z next day, still the 10th in São Paulo
  await w.run();
  t('late-night post is dated in São Paulo time', w.pages.get('a').properties['Publish Date'].date.start, '2030-03-10');
}
{
  const w = world([]);
  w.failList = 'graph down';
  t('empty queue is a quiet no-op', [(await w.run()).code, w.errors], [0, []]);
}

/* ── spacing lookup ────────────────────────────────────────── */
{
  const w = world([card('a')]);
  w.failList = 'graph down';
  const r = await w.run();
  t('lookup failure: nothing published, exit 1, card untouched', [r.code, w.published.length, w.writes.length], [1, 0, 0]);
  t('lookup failure says Failed', w.errors[0].startsWith('Failed:'), true);
  w.failList = null;
  t('next run publishes', [(await w.run()).code, w.published.length], [0, 1]);
}
{
  const w = world([card('a')]);
  w.profile = [{ id: 'by-hand', timestamp: 'not a date' }];
  t('unreadable timestamp is a lookup failure', [(await w.run()).code, w.published.length], [1, 0]);
  w.profile = [];
  t('a profile with no posts can publish', [(await w.run()).code, w.published.length], [0, 1]);
}

/* ── cards that provably never published ───────────────────── */
const broken = [
  ['missing folder', { name: 'missing-folder' }, {}, /not found/],
  ['bad card id', { name: '../x' }, {}, /valid staged folder/],
  ['no caption', { caption: '' }, {}, /caption/],
  ['media unreachable', {}, { unreachable: true }, /not reachable/],
  ['container creation failed', {}, { failCreate: 'bad image' }, /bad image/],
  ['container ERROR', {}, { status: () => 'ERROR' }, /status ERROR/],
  ['publish rejected with 4xx', {}, { failPublish: definite('rejected') }, /rejected/],
];
for (const [name, cardOpts, worldOpts, reason] of broken) {
  const w = world([card('bad', { created: 1, ...cardOpts }), card('good', { created: 2 })], worldOpts);
  const r = await w.run();
  t(`${name}: Needs Edit, exit 1, nothing published`, [r.code, w.status_('bad'), w.published.length], [1, 'Needs Edit', 0]);
  t(`${name}: reason in Notes`, reason.test(w.notes('bad')), true);
  t(`${name}: Failed line`, w.errors.some((e) => e.startsWith('Failed:')), true);
  t(`${name}: nothing left pending`, w.records(), []);
  Object.assign(w, { unreachable: false, failCreate: null, failPublish: null, status: () => 'FINISHED' });
  const next = await w.run();
  t(`${name}: the next run moves on`, [next.code, w.status_('good'), w.status_('bad')], [0, 'Published', 'Needs Edit']);
}
{
  const w = world([card('r', { type: 'Reel', extra: { 'Media URL': { url: null } } })]);
  await w.run();
  t('Reel without a Media URL', [w.status_('r'), /Media URL/.test(w.notes('r'))], ['Needs Edit', true]);
}

/* ── passing problems: try again without bothering Jorge ───── */
for (const [name, setup] of [
  ['network error while creating the container', { failCreate: Object.assign(new Error('fetch failed'), { name: 'TypeError' }) }],
  ['rate limit while creating the container', { failCreate: Object.assign(new Error('limit'), { status: 400, graphError: { code: 4 } }) }],
  ['site briefly down', { siteDown: Object.assign(new Error('HTTP 503'), { status: 503 }) }],
]) {
  const w = world([card('a')], setup);
  const r = await w.run();
  t(`${name}: still approved, no alert`, [r.code, w.status_('a'), w.published.length, w.notes('a')], [0, 'Approved For Publishing', 0, '']);
  Object.assign(w, { failCreate: null, siteDown: null });
  t(`${name}: published by the next run, once`, [(await w.run()).code, w.status_('a'), w.published.length, w.records()], [0, 'Published', 1, []]);
}
{
  const w = world([card('a'), card('b', { created: 2 })], { failCreate: timeout() });
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await w.run()).code);
  t('fourth failure in a row: Needs Edit and an alert', [codes, w.status_('a'), w.records()], [[0, 0, 0, 1], 'Needs Edit', []]);
  w.failCreate = null;
  await w.run();
  t('and the next card is free to go', w.status_('b'), 'Published');
}
{
  const w = world([card('a')], { failCreate: timeout() });
  await w.run();
  w.pages.get('a').properties.Status = { select: { name: 'Archived' } };
  await w.run();
  t('a card taken out of the queue is forgotten', w.records(), []);
}
{
  const w = world([card('a')], { failCreate: timeout() });
  w.failUpdate = (p) => (p.Status?.select.name === 'Approved For Publishing' ? 'notion down' : null);
  t('cannot re-approve: exit 1, never silent', [(await w.run()).code, w.status_('a')], [1, 'Produced']);
}

/* ── a run that dies between the lock and the container ────── */
{
  const w = world([card('a')]);
  w.deps.graph.createContainer = () => new Promise(() => {});   // never answers: the process is killed here
  w.run();
  await new Promise((r) => setTimeout(r, 20));
  t('killed after the lock: the card is locked and there is a trace', [w.status_('a'), w.records().map((r) => r.phase)], ['Produced', ['creating']]);
  w.deps.graph.createContainer = async (spec) => { w.containers.push({ id: 'c1', ...spec }); return 'c1'; };
  await w.run();
  t('other runs leave it alone while the hold lasts', w.status_('a'), 'Produced');
  w.later(11 * 60_000);
  await w.run();
  t('then it goes back to the queue', [w.status_('a'), w.records()[0].tries], ['Approved For Publishing', 1]);
  await w.run();
  t('and is published once', [w.status_('a'), w.published.length, w.records()], ['Published', 1, []]);
}
{
  // Notion applies the status but the reply gets lost.
  const w = world([card('a')]);
  const realUpdate = w.deps.notion.update;
  w.deps.notion.update = async (id, props) => { await realUpdate(id, props); throw new Error('socket hang up'); };
  t('lost reply to the lock: exit 1, nothing sent', [(await w.run()).code, w.containers.length], [1, 0]);
  w.deps.notion.update = realUpdate;
  await w.run();
  await w.run();
  t('the card still goes out, once', [w.status_('a'), w.published.length], ['Published', 1]);
}

/* ── one publisher at a time ───────────────────────────────── */
{
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pub-lock-')), 'publish.lock');
  let inner;
  const outer = await withPublishLock(async () => { inner = await withPublishLock(async () => 'second', { file }); return 'first'; }, { file });
  t('a second run stands down while the first works', [outer, inner], [{ ran: true, result: 'first' }, { ran: false }]);
  t('the lock is gone afterwards', fs.existsSync(file), false);
  await withPublishLock(async () => { throw new Error('x'); }, { file }).catch(() => {});
  t('also after a failure', fs.existsSync(file), false);
  fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 30, at: Date.now() }));
  t('a lock from a dead process is taken over', (await withPublishLock(async () => 1, { file })).ran, true);
  fs.writeFileSync(file, '');
  t('a lock being written right now is respected', (await withPublishLock(async () => 1, { file })).ran, false);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() - 21 * 60_000 }));
  t('a lock older than any run is taken over', (await withPublishLock(async () => 1, { file })).ran, true);
}

/* ── lock ──────────────────────────────────────────────────── */
{
  const w = world([card('a')]);
  w.failUpdate = () => 'notion down';
  const r = await w.run();
  t('lock cannot be written: nothing is sent to Instagram', [r.code, w.containers.length, w.published.length], [1, 0, 0]);
  w.failUpdate = () => null;
  await w.run();
  t('and the next run publishes it once', w.published.length, 1);
}

/* ── media_publish with no clear answer ────────────────────── */
{
  const w = world([card('a'), card('b', { created: 2 })], { failPublish: timeout(), liveOnFail: true });
  const r = await w.run();
  t('timeout but the post is on the profile: success', [r.code, w.status_('a')], [0, 'Published']);
  t('with its id', w.pages.get('a').properties['IG Media ID'].rich_text[0].plain_text, 'media-1');
  w.failPublish = null;
  w.later(4 * HOUR);
  await w.run();
  t('next run takes the next card, no repeat', [w.published.length, w.status_('b')], [2, 'Published']);
}
{
  const w = world([card('a'), card('b', { created: 2 })], { failPublish: timeout() });
  const r = await w.run();
  t('timeout and nothing on the profile: parked, exit 1', [r.code, w.status_('a')], [1, 'Produced']);
  t('Notes tell Jorge what to check, in Portuguese', /Confira o perfil/.test(w.notes('a')), true);
  t('no em dash in the note', w.notes('a').includes('\u2014'), false);
  t('no attempt kept, so it is never retried', w.records(), []);
  w.failPublish = null;
  await w.run();
  await w.run();
  t('later runs publish the other card only', [w.published.length, w.status_('a'), w.status_('b')], [1, 'Produced', 'Published']);
}
{
  const w = world([card('a', { caption: 'Mesma legenda' })], { failPublish: timeout() });
  w.profile = [{ id: 'yesterday', timestamp: '2030-03-09T12:00:00+0000', caption: 'Mesma legenda' }];
  await w.run();
  t('an older post with the same caption is not taken as this one', w.status_('a'), 'Produced');
}
{
  const w = world([card('a')], { failPublish: timeout() });
  const realNewest = w.deps.graph.newestMedia;
  let calls = 0;
  w.deps.graph.newestMedia = async (n) => { calls++; if (calls > 1) throw new Error('down'); return realNewest(n); };
  const r = await w.run();
  t('profile unreadable after a timeout: parked', [r.code, w.status_('a'), /Confira/.test(w.notes('a'))], [1, 'Produced', true]);
}

/* ── published, but Notion fails ───────────────────────────── */
{
  const w = world([card('a'), card('b', { created: 2 })]);
  w.failUpdate = (p) => (p.Status?.select.name === 'Published' ? 'notion down' : null);
  const r = await w.run();
  t('final write fails: exit 1, card stays locked', [r.code, w.status_('a'), w.published.length], [1, 'Produced', 1]);
  t('media id printed', w.errors.join(' ').includes('media-1'), true);
  w.later(4 * HOUR);
  await w.run();
  t('next run, Notion still down: not published again', w.published, ['media-1']);
  w.failUpdate = () => null;
  await w.run();
  t('once Notion is back the card is closed', [w.status_('a'), w.pages.get('a').properties['IG Media ID'].rich_text[0].plain_text], ['Published', 'media-1']);
  t('and dated when it went out', w.pages.get('a').properties['Publish Date'].date.start, '2030-03-10');
  w.later(4 * HOUR);
  await w.run();
  t('then the queue continues', w.published.length, 2);
}
{
  const w = world([card('a')]);
  let tries = 0;
  w.failUpdate = (p) => (p.Status?.select.name === 'Published' && ++tries < 3 ? 'blip' : null);
  t('a short Notion blip is retried', [(await w.run()).code, w.status_('a')], [0, 'Published']);
}

/* ── slow processing ───────────────────────────────────────── */
{
  let code = 'IN_PROGRESS';
  const w = world([card('slow', { type: 'Reel' })], { status: () => code });
  const r = await w.run();
  t('slow container is not a failure', [r.code, w.status_('slow'), w.published.length], [0, 'Produced', 0]);
  const [rec] = w.records();
  t('attempt saved', [rec.cardId, rec.containerId, rec.kind, typeof rec.createdAt], ['slow', 'cont-1', 'REELS', 'string']);
  code = 'FINISHED';
  w.later(15 * MINUTE);
  await w.run();
  t('resumed with the same container', [w.containers.length, w.published.length, w.status_('slow')], [1, 1, 'Published']);
  t('attempt cleared', w.records(), []);
}
{
  const w = world([card('slow', { type: 'Reel' })], { status: (id) => (id === 'cont-1' ? 'IN_PROGRESS' : 'FINISHED') });
  await w.run();
  w.pages.set('next', card('next', { created: 2 }));
  w.later(15 * MINUTE);
  await w.run();
  t('a card still processing does not block the queue', [w.status_('next'), w.status_('slow')], ['Published', 'Produced']);
  w.later(25 * HOUR);
  const r = await w.run();
  t('expired after 24 h: Needs Edit, exit 1', [r.code, w.status_('slow'), w.records()], [1, 'Needs Edit', []]);
  t('expiry explained', /24 horas/.test(w.notes('slow')), true);
}
for (const [end, status] of [['ERROR', 'Needs Edit'], ['EXPIRED', 'Needs Edit']]) {
  let code = 'IN_PROGRESS';
  const w = world([card('slow', { type: 'Reel' })], { status: () => code });
  await w.run();
  code = end;
  w.later(15 * MINUTE);
  const r = await w.run();
  t(`resume finds ${end}`, [r.code, w.status_('slow'), w.records(), w.published.length], [1, status, [], 0]);
}
{
  let code = 'IN_PROGRESS';
  const w = world([card('slow', { type: 'Reel' })], { status: () => code });
  await w.run();
  code = new Error('poll blip');
  w.later(15 * MINUTE);
  const r = await w.run();
  t('status check fails on resume: kept for later, exit 1', [r.code, w.records().length, w.status_('slow')], [1, 1, 'Produced']);
  code = 'FINISHED';
  await w.run();
  t('and then published', w.status_('slow'), 'Published');
}
{
  let code = 'IN_PROGRESS';
  const w = world([card('slow', { type: 'Reel' })], { status: () => code });
  await w.run();
  w.pages.get('slow').properties.Status = { select: { name: 'Needs Edit' } };
  code = 'FINISHED';
  w.later(15 * MINUTE);
  await w.run();
  t('a waiting card that Jorge pulled back is not published', [w.published.length, w.records()], [0, []]);
}
{
  let code = 'IN_PROGRESS';
  const w = world([card('slow', { type: 'Reel' })], { status: () => code });
  await w.run();
  w.profile.unshift({ id: 'by-hand', timestamp: new Date(w.deps.clock.now()).toISOString(), caption: 'x' });
  code = 'FINISHED';
  w.later(15 * MINUTE);
  await w.run();
  t('resume also respects the gap', [w.published.length, w.records().length], [0, 1]);
}

/* ── a run that died half way ──────────────────────────────── */
const orphan = (w, over) => w.deps.attempts.save({
  cardId: 'a', containerId: 'cont-9', kind: 'IMAGE', caption: 'Legenda a',
  createdAt: new Date(START).toISOString(), heldUntil: new Date(START + 10 * MINUTE).toISOString(), ...over,
});
{
  const w = world([card('a', { status: 'Produced' }), card('b', { created: 2 })]);
  orphan(w, { phase: 'publishing', startedAt: new Date(START).toISOString() });
  await w.run();
  t('while another run holds a card, publish nothing', [w.published.length, w.records().length], [0, 1]);
  w.later(15 * MINUTE);
  const r = await w.run();
  t('died during publish: never publishes that container again', [r.code, w.published.length, w.status_('a'), w.records()], [1, 0, 'Produced', []]);
  await w.run();
  t('then the queue continues', w.status_('b'), 'Published');
}

/* ── pre-publish checks ────────────────────────────────────── */
{
  const w = world([card('a')]);
  let seen;
  const r = await w.run({ checks: async (c) => { seen = c; return { ok: false, reasons: ['sem pilar', 'sem fonte'] }; } });
  t('failed checks: Needs Edit with every reason', [r.code, w.status_('a'), w.notes('a').includes('sem pilar') && w.notes('a').includes('sem fonte')], [1, 'Needs Edit', true]);
  t('nothing sent to Instagram', w.containers.length, 0);
  t('hook receives the card', [seen.pageId, seen.name, seen.type, seen.caption, !!seen.page.properties], ['a', 'a', 'Carousel', 'Legenda a', true]);
  const crash = world([card('a')]);
  await crash.run({ checks: async () => { throw new Error('checker crashed'); } });
  t('a crashing check does not block the queue', crash.status_('a'), 'Needs Edit');
}

/* ── the Instagram calls ───────────────────────────────────── */
{
  const calls = [];
  const client = instagramClient({ token: 'tok', igUserId: '9' }, async (method, apiPath, params) => {
    calls.push({ method, apiPath, params });
    if (method === 'GET') return { data: [{ id: 'm' }], status_code: 'FINISHED' };
    return { id: `id-${calls.length}` };
  });
  await client.newestMedia(1);
  t('spacing lookup asks for id and timestamp only', [calls[0].apiPath, calls[0].params.fields, calls[0].params.limit], ['/9/media', 'id,timestamp', '1']);
  await client.newestMedia(5);
  t('recovery lookup also asks for captions', calls[1].params.fields, 'id,timestamp,caption');
  calls.length = 0;
  t('carousel: parent container id', await client.createContainer({ kind: 'CAROUSEL', urls: ['u1', 'u2'], caption: 'c' }), 'id-3');
  t('carousel: children then parent', [calls[0].params.is_carousel_item, calls[2].params.children, calls[2].params.caption], ['true', 'id-1,id-2', 'c']);
  calls.length = 0;
  await client.createContainer({ kind: 'IMAGE', urls: ['u1'], caption: 'c' });
  await client.createContainer({ kind: 'REELS', videoUrl: 'v', caption: 'c' });
  t('single image and reel', [calls[0].params.image_url, calls[1].params.media_type, calls[1].params.video_url], ['u1', 'REELS', 'v']);
  calls.length = 0;
  await client.publish('cont');
  t('publish sends the container', [calls[0].apiPath, calls[0].params.creation_id], ['/9/media_publish', 'cont']);
  await client.containerStatus('cont');
  t('status reads the container', calls[1].apiPath, '/cont');
  const empty = instagramClient({ token: 'tok', igUserId: '9' }, async () => ({}));
  await rejects('a publish reply without an id is an error', () => empty.publish('c'), /without a media id/);
  await rejects('a media list that is missing is an error', () => empty.newestMedia(1), /no media list/);
}
{
  let time = 0;
  const clock = { now: () => time, sleep: async (ms) => { time += ms; } };
  t('wait gives up as pending', (await waitForContainer('c', async () => ({ status_code: 'IN_PROGRESS' }), clock)).state, 'PENDING');
  await rejects('a status error is thrown without onPollError', () => waitForContainer('c', async () => { throw new Error('boom'); }, clock), /boom/);

  process.env.INSTAGRAM_ACCESS_TOKEN = 'tok';
  process.env.INSTAGRAM_USER_ID = '9';
  const answers = (code) => async (url, init) => reply(200, init.method === 'GET' ? { status_code: code, status: 'why' } : { id: 'new' })();
  globalThis.fetch = answers('FINISHED');
  t('command line reel publish still works', await cmdPublishReel({ videoUrl: 'https://example.com/a.mp4', caption: 'c' }), 'new');
  globalThis.fetch = answers('ERROR');
  await rejects('command line reports a processing error', () => cmdPublishReel({ videoUrl: 'https://example.com/a.mp4' }), /processing failed: why/);
  globalThis.fetch = realFetch;
  delete process.env.INSTAGRAM_ACCESS_TOKEN;
  delete process.env.INSTAGRAM_USER_ID;
}

/* ── the attempts file or Notion failing mid-publish ───────── */
{
  const w = world([card('a')]);
  const realSave = w.deps.attempts.save;
  w.deps.attempts.save = () => { throw new Error('disk full'); };
  const r = await w.run();
  t('cannot record the attempt: nothing sent, card back in the queue', [r.code, w.published.length, w.status_('a')], [1, 0, 'Approved For Publishing']);
  w.deps.attempts.save = (rec) => { if (rec.phase === 'publishing') throw new Error('disk full'); realSave(rec); };
  await w.run();
  t('same just before publishing', [w.published.length, w.status_('a')], [0, 'Approved For Publishing']);
  w.deps.attempts.save = realSave;
  await w.run();
  t('publishes once the disk is back', w.published.length, 1);
}
{
  const w = world([card('a'), card('b', { created: 2 })], { failCreate: 'bad image' });
  w.failUpdate = (p) => (p.Status?.select.name === 'Needs Edit' ? 'notion down' : null);
  const r = await w.run();
  t('Needs Edit cannot be written: exit 1, card stays locked', [r.code, w.status_('a'), w.errors.some((e) => e.includes('bad image'))], [1, 'Produced', true]);
  Object.assign(w, { failCreate: null, failUpdate: () => null });
  await w.run();
  t('the next run finds it and puts it back in the queue', w.status_('a'), 'Approved For Publishing');
  await w.run();
  t('and it goes out once', [w.status_('a'), w.published.length], ['Published', 1]);
}

/* ── dry run ───────────────────────────────────────────────── */
{
  const w = world([card('a'), card('b', { created: 2 })]);
  const r = await w.run({ dryRun: true });
  t('dry run names the card and writes nothing', [r.code, w.writes.length, w.containers.length, w.records()], [0, 0, 0, []]);
  t('dry run output', /\[dry-run\].*Would publish "a"/.test(w.logs.join('\n')), true);
  w.profile.unshift({ id: 'just', timestamp: new Date(START - HOUR).toISOString() });
  w.logs.length = 0;
  await w.run({ dryRun: true });
  t('dry run explains the wait', /3 h/.test(w.logs.join('\n')), true);
  const bad = world([card('z', { name: 'missing-z' })]);
  await bad.run({ dryRun: true });
  t('dry run explains a broken card without touching it', [bad.writes.length, /not found/.test(bad.logs.join('\n'))], [0, true]);
  const dead = world([card('a', { status: 'Produced' })]);
  orphan(dead, { phase: 'publishing', startedAt: new Date(START).toISOString(), heldUntil: null });
  await dead.run({ dryRun: true });
  t('dry run leaves unfinished attempts alone', [dead.writes.length, dead.records().length], [0, 1]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
