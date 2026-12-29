/* Tests for the 4-hourly collector. Graph API, Notion, clock and sleep are fakes; the
   database is a real SQLite file in a temporary folder. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { openStore } from './ig-store.mjs';
import { collect, main, createGraphClient, dueHorizons, hourSlot } from './ig-collect.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};

const HOUR = 3_600_000;
const NOW = new Date('2026-03-10T12:00:00Z');
const ago = (hours, from = NOW) => new Date(from.getTime() - hours * HOUR).toISOString().replace('.000Z', '+0000');
const media = (id, hours, over = {}) => ({ id, timestamp: ago(hours), media_type: 'IMAGE', media_product_type: 'FEED', permalink: `https://example.com/${id}`, caption: id, ...over });
const card = (mediaId, origin) => ({ id: `page-${mediaId}`, properties: {
  'IG Media ID': { rich_text: [{ plain_text: mediaId }] },
  Origin: { select: origin ? { name: origin } : null },
} });
const gone = (p) => new Error(`Graph API GET ${p} failed — GraphMethodException: Unsupported get request. Object with ID does not exist`);

/** Fake Graph API: media is paginated 2 per page, newest first. */
function fakeGraph({ posts = [], stories = [], broken = {}, pageSize = 2 } = {}) {
  const calls = [];
  let live = 0, peak = 0;
  const graphCall = async (method, apiPath, params) => {
    calls.push({ method, apiPath, ...params });
    live++; peak = Math.max(peak, live);
    await new Promise((r) => setImmediate(r));
    live--;
    if (broken[apiPath]) throw broken[apiPath](apiPath);
    if (apiPath === '/me/media') {
      const sorted = [...posts].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
      const start = Number(params.after || 0);
      const data = sorted.slice(start, start + pageSize);
      const more = start + pageSize < sorted.length;
      return { data, paging: { cursors: { after: String(start + data.length) }, ...(more ? { next: 'x' } : {}) } };
    }
    if (apiPath === '/me/stories') return { data: stories };
    const m = /^\/([^/]+)\/insights$/.exec(apiPath);
    if (m) return { data: params.metric.split(',').map((name) => ({ name, values: [{ value: 7 }] })) };
    return { id: apiPath.slice(1) };
  };
  return { graphCall, calls, peak: () => peak };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-collect-'));
let n = 0;
const opened = [];
function setup(graph, { cards = [], notionDown = false, now = NOW, ...over } = {}) {
  const dir = path.join(tmp, String(++n));
  fs.mkdirSync(dir);
  const clock = { now };
  const store = openStore(path.join(dir, 'ig-metrics.db'), { clock: () => clock.now });
  opened.push(store);
  const notion = { databaseId: 'db', queryDatabase: async () => { if (notionDown) throw new Error('Notion API down'); return cards; } };
  const deps = { graphCall: graph.graphCall, store, notion, clock: () => clock.now, token: 'x', sleep: async () => {}, backupDir: path.join(dir, 'backups'), log: () => {}, ...over };
  return { store, deps, clock, dir };
}
const horizonsOf = (store, id) => store.snapshots({ includeMissed: true }).filter((s) => s.mediaId === id)
  .map((s) => (s.metrics.missed ? `${s.horizon}!` : s.horizon)).sort();

/* pure rules */
t('slot: just published', hourSlot(0), 'H04');
t('slot: 3.99h', hourSlot(3.99), 'H04');
t('slot: 4h', hourSlot(4), 'H08');
t('slot: 47.99h', hourSlot(47.99), 'H48');
t('slot: 48h is over', hourSlot(48), null);
t('slot: future timestamp', hourSlot(-1), 'H04');
const due = (age, done = []) => dueHorizons(age, new Set(done)).map((d) => (d.missed ? `${d.horizon}!` : d.horizon));
t('before day 1', due(23.99), []);
t('exactly day 1', due(24), ['D1']);
t('exactly 1.5 x day 1 is still taken', due(36), ['D1']);
t('after 1.5 x day 1 it is missed', due(36.01), ['D1!']);
t('day 3 boundary', due(72, ['D1']), ['D3']);
t('day 3 late limit', due(108.01, ['D1']), ['D3!']);
t('day 7', due(168, ['D1', 'D3']), ['D7']);
t('day 7 late limit', due(252, ['D1', 'D3']), ['D7']);
t('day 28 missed run, taken late', due(1008, ['D1', 'D3', 'D7']), ['D28']);
t('day 28 too late', due(1008.01, ['D1', 'D3', 'D7']), ['D28!']);
t('several due at once', due(100), ['D1!', 'D3']);
t('nothing twice', due(100, ['D1', 'D3']), []);

/* a normal run, then a second one */
{
  const graph = fakeGraph({ posts: [media('new', 2), media('day1', 30), media('old', 40 * 24), media('ancient', 90 * 24), media('x1', 100 * 24), media('x2', 110 * 24), media('x3', 120 * 24)],
    stories: [{ id: 'st1', timestamp: ago(3), media_type: 'IMAGE' }] });
  const { store, deps } = setup(graph, { cards: [card('new'), card('day1', 'Kit')] });
  const r = await collect(deps);
  t('run ok', [r.ok, r.failures], [true, []]);
  t('first run of the day stores the whole inventory', store.hasInventory('2026-03-10'), true);
  t('new post: hourly reading only', horizonsOf(store, 'new'), ['H04']);
  t('day-old post: hourly and D1', horizonsOf(store, 'day1'), ['D1', 'H32']);
  t('old post: missed horizons, D28 taken late', horizonsOf(store, 'old'), ['D1!', 'D28', 'D3!', 'D7!']);
  t('exact age kept', store.snapshots({ horizon: 'D28' })[0].ageHours, 960);
  t('posts outside the window are not tracked', store.posts().map((p) => p.mediaId).sort(), ['day1', 'new', 'old']);
  t('origin from Notion', Object.fromEntries(store.posts().map((p) => [p.mediaId, p.origin]).sort()), { day1: 'Kit', new: 'Pipeline', old: 'Jorge' });
  t('story saved', store.stories().map((s) => s.mediaId), ['st1']);
  t('backup written', fs.existsSync(path.join(deps.backupDir, 'ig-metrics-2026-03-10.db')), true);
  t('run recorded', store.runs().map((x) => x.ok), [true]);
  t('at most 6 in parallel', graph.peak() <= 6, true);

  const count = store.snapshots({ includeMissed: true }).length;
  const before = graph.calls.length;
  await collect(deps);
  t('second run adds nothing', [store.snapshots({ includeMissed: true }).length, store.posts().length, store.stories().length], [count, 3, 1]);
  t('second run stops listing at the window', graph.calls.slice(before).filter((c) => c.apiPath === '/me/media').length, 2);
}

/* parallel limit under load */
{
  const graph = fakeGraph({ posts: Array.from({ length: 40 }, (_, i) => media(`p${i}`, 1 + i)), pageSize: 100 });
  const { store, deps } = setup(graph);
  await collect(deps);
  t('40 posts, never more than 6 at once', graph.peak(), 6);
}

/* Notion down */
{
  const graph = fakeGraph({ posts: [media('known', 5), media('fresh', 2)] });
  const { store, deps } = setup(graph, { notionDown: true });
  store.upsertPost({ mediaId: 'known', origin: 'Pipeline', publishedAt: ago(5) });
  const r = await collect(deps);
  t('Notion failure fails the run', [r.ok, r.failures.some((f) => /Notion/.test(f))], [false, true]);
  t('keeps the known origin, does not guess', Object.fromEntries(store.posts().map((p) => [p.mediaId, p.origin]).sort()), { fresh: null, known: 'Pipeline' });
  t('readings are still saved', store.snapshots({ horizon: 'H04' }).map((s) => s.mediaId), ['fresh']);
}

/* removed between listing and reading */
{
  const graph = fakeGraph({ posts: [media('dead', 30), media('ok', 30)], broken: { '/dead/insights': gone, '/dead': gone } });
  const { store, deps } = setup(graph);
  const r = await collect(deps);
  t('a removed post is not a failure', [r.ok, r.summary.gone], [true, 1]);
  t('the other post is saved', horizonsOf(store, 'ok'), ['D1', 'H32']);
  t('nothing stored for the removed one', horizonsOf(store, 'dead'), []);
}
{
  const graph = fakeGraph({ posts: [media('locked', 30)], broken: { '/locked/insights': gone } });
  const { store, deps } = setup(graph);
  t('"does not exist" on a post that still loads is a failure', (await collect(deps)).ok, false);
}

/* partial failure and exit code */
{
  const graph = fakeGraph({ posts: [media('bad', 30), media('good', 30)], broken: {
    '/bad/insights': () => new Error('Graph API failed — OAuthException: something broke'),
    '/me/stories': () => new Error('Graph API failed — stories unavailable'),
  } });
  const { store, deps } = setup(graph);
  const errors = [];
  const code = await main([], { ...deps, error: (m) => errors.push(m) });
  t('exit code 1', code, 1);
  t('clear message', errors.some((m) => m.startsWith('Failed: ')), true);
  t('what worked was saved', horizonsOf(store, 'good'), ['D1', 'H32']);
  t('run recorded as failed', store.runs().map((x) => x.ok), [false]);
}
{
  const graph = fakeGraph({ posts: [media('good', 30)] });
  const { deps } = setup(graph);
  t('exit code 0', await main([], deps), 0);
}

/* rate limit */
{
  const waits = [];
  let calls = 0;
  const client = createGraphClient(async () => {
    if (++calls < 3) throw new Error('(#4) Application request limit reached');
    return { ok: 1 };
  }, { sleep: async (ms) => waits.push(ms) });
  t('backs off then succeeds', await client('GET', '/x', {}), { ok: 1 });
  t('delays grow', waits.length === 2 && waits[1] > waits[0], true);
  let tries = 0;
  const hopeless = createGraphClient(async () => { tries++; throw new Error('(#4) Application request limit reached'); }, { sleep: async () => {} });
  let message = '';
  await hopeless('GET', '/x', {}).catch((e) => { message = e.message; });
  t('gives up', [/request limit/.test(message), tries], [true, 4]);
}

/* unsupported metric */
{
  const graph = fakeGraph({ posts: [media('r', 30, { media_type: 'VIDEO', media_product_type: 'REELS' })] });
  const inner = graph.graphCall;
  graph.graphCall = async (m, p, params) => {
    if (params.metric?.includes('reels_skip_rate')) throw new Error('(#100) metric reels_skip_rate is not supported');
    return inner(m, p, params);
  };
  const { store, deps } = setup(graph);
  const r = await collect(deps);
  t('other metrics saved', store.snapshots({ horizon: 'D1' })[0].metrics.reach, 7);
  t('rejected metric is reported', [r.ok, r.failures.some((f) => /reels_skip_rate/.test(f))], [false, true]);
}

/* account numbers and São Paulo day change */
const FULL_DAY = { followers: 1000, mediaCount: 50, reach: 90, profileVisits: 8, follows: 2, unfollows: 1, bioTaps: 0, newsletterActive: 20 };
{
  const graph = fakeGraph({ posts: [media('a', 30 * 24)] });
  let asked = 0;
  const answers = [{ ...FULL_DAY, reach: null, errors: ['reach: down'] }, { ...FULL_DAY, errors: [] }];
  const { store, deps } = setup(graph, { fetchAccountDay: async () => answers[asked++] });
  const first = await collect(deps);
  t('a missing number is reported, the rest is saved', [first.ok, store.accountDays()[0].followers, store.accountDays()[0].reach], [false, 1000, null]);
  const second = await collect(deps);
  t('and read again by the next run', [second.ok, store.accountDays()[0].reach], [true, 90]);
  await collect(deps);
  t('complete numbers are not read again', asked, 2);
}
{
  const graph = fakeGraph({ posts: [media('a', 30 * 24)] });
  const { store, deps } = setup(graph, { fetchAccountDay: async (day) => (day === '2026-03-07' ? { ...FULL_DAY, reach: 95, followers: 7777 } : FULL_DAY) });
  store.saveAccountDay({ ...FULL_DAY, day: '2026-03-07' });
  await collect(deps);
  t('two days later the activity is settled, the follower count of that day stays', store.accountDays().map((a) => [a.day, a.reach, a.followers]), [['2026-03-07', 95, 1000], ['2026-03-09', 90, 1000]]);
}
{
  const asked = [];
  const graph = fakeGraph({ posts: [media('a', 30 * 24), media('b', 31 * 24, { media_type: 'VIDEO', media_product_type: 'REELS', is_shared_to_feed: true })] });
  const { store, deps, clock } = setup(graph, { now: new Date('2026-03-10T02:00:00Z'), fetchAccountDay: async (day) => { asked.push(day); return FULL_DAY; } });
  await collect(deps);
  t('account day is the last full São Paulo day', asked, ['2026-03-08']);
  clock.now = new Date('2026-03-10T02:59:00Z');
  await collect(deps);
  t('same São Paulo day: not asked again', asked.length, 1);
  clock.now = new Date('2026-03-10T03:00:00Z');
  const before = graph.calls.length;
  await collect(deps);
  t('new São Paulo day, but Instagram has not closed it yet', asked.length, 1);
  t('new inventory', store.hasInventory('2026-03-10'), true);
  t('two backups', fs.readdirSync(deps.backupDir).sort(), ['ig-metrics-2026-03-09.db', 'ig-metrics-2026-03-10.db']);
  clock.now = new Date('2026-03-10T11:00:00Z');
  await collect(deps);
  t('asked once Instagram has closed the day', asked, ['2026-03-08', '2026-03-09']);
  t('account stored', store.accountDays().map((a) => a.day), ['2026-03-08', '2026-03-09']);
  t('full listing on a new day', graph.calls.slice(before).some((c) => c.apiPath === '/me/media'), true);
}
{
  const posts = [media('a', 100 * 24), media('b', 101 * 24), media('c', 102 * 24)];
  const graph = fakeGraph({ posts });
  const { store, deps, clock } = setup(graph);
  await collect(deps);
  posts.splice(1, 1);
  clock.now = new Date(NOW.getTime() + 24 * HOUR);
  const r = await collect(deps);
  t('removed post shows in the inventory diff', r.summary.inventory, { added: [], removed: ['b'], leftGrid: [] });
  posts.splice(0, posts.length);
  clock.now = new Date(NOW.getTime() + 48 * HOUR);
  const empty = await collect(deps);
  t('an empty listing is not read as "everything removed"', [empty.ok, store.hasInventory('2026-03-12')], [false, false]);
}
{
  const graph = fakeGraph({ posts: [media('a', 30)] });
  const { store, deps } = setup(graph, { fetchAccountDay: async () => { throw new Error('account API down'); } });
  const r = await collect(deps);
  t('account failure keeps the rest', [r.ok, horizonsOf(store, 'a').length, store.hasInventory('2026-03-10'), fs.readdirSync(deps.backupDir).length], [false, 2, true, 1]);
}
{
  const graph = fakeGraph({ posts: [media('a', 30)] });
  const inner = graph.graphCall;
  graph.graphCall = async (m, p, params) => {
    if (params.fields?.includes('is_shared_to_feed')) throw new Error('(#100) Tried accessing nonexisting field (is_shared_to_feed)');
    return inner(m, p, params);
  };
  const { store, deps } = setup(graph);
  t('listing works without the grid field', [(await collect(deps)).ok, store.posts().length], [true, 1]);
}

/* dry run */
{
  const graph = fakeGraph({ posts: [media('a', 30)], stories: [{ id: 's', timestamp: ago(2) }] });
  const { store, deps } = setup(graph, { fetchAccountDay: async () => ({ followers: 1000 }) });
  const out = [];
  const code = await main(['--dry-run'], { ...deps, log: (m) => out.push(m) });
  t('dry run exits 0', code, 0);
  t('dry run writes nothing', [store.posts().length, store.stories().length, store.accountDays().length, store.runs().length, store.hasInventory('2026-03-10'), fs.existsSync(deps.backupDir)], [0, 0, 0, 0, false, false]);
  t('dry run prints a table', /a\s.*D1/.test(out.join('\n')), true);
}

for (const store of opened) store.close();
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
