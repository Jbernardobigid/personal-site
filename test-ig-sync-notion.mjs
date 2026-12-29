/* Tests for the Notion card sync. Notion, the store and the clock are fakes. */
import { createNotion, sync, main, tierFor, normalizeLink, cardName } from './ig-sync-notion.mjs';
import { prop, getRichText, getSelect, getNumber, getUrl, getDate, getTitle } from './notion-api.mjs';
import { fakeNotion, fakeStore, makePost, card, t, done } from './test-ig-notion-fakes.mjs';

const NOW = new Date('2030-03-20T12:00:00Z');
const clock = () => NOW;

async function run(notionFake, store, extra = {}) {
  const notion = createNotion({ request: notionFake.request, databaseId: 'db', sleep: async () => {}, interval: 0 });
  return sync({ notion, store, clock, ...extra });
}

/* ── creating cards ────────────────────────────────────────── */
{
  const n = fakeNotion();
  const s = fakeStore({ posts: [
    makePost('1', { format: 'reel', caption: 'Primeira linha do post\nresto #tag', publishedAt: '2030-03-11T01:30:00Z' }),
    makePost('2', { format: 'carousel' }),
    makePost('3', { format: 'image', caption: null }),
  ] });
  const r = await run(n, s);
  t('three cards created', [r.ok, r.summary.created, n.pages.length], [true, 3, 3]);
  const p = n.byMedia('1');
  t('card fields', [getSelect(p, 'Status'), getSelect(p, 'Type'), getSelect(p, 'Origin'), getDate(p, 'Publish Date'), getUrl(p, 'Link'), getUrl(p, 'Media URL')],
    ['Published', 'Reel', 'Jorge', '2030-03-10', 'https://www.instagram.com/p/x1/', null]);
  t('name from first line and local date', getTitle(p), 'Primeira linha do post (2030-03-10)');
  t('caption kept', getRichText(p, 'Caption'), 'Primeira linha do post\nresto #tag');
  t('types', [getSelect(n.byMedia('2'), 'Type'), getSelect(n.byMedia('3'), 'Type')], ['Carousel', 'Single']);
  t('unknown numbers stay empty', [getNumber(p, 'D7 Reach'), getSelect(p, 'Tier')], [null, null]);

  const writes = n.writes.length;
  const again = await run(n, s);
  t('second run writes nothing', [again.summary.created, again.summary.updated, n.writes.length], [0, 0, writes]);
}
t('long first line is shortened', cardName({ caption: 'a '.repeat(100), publishedAt: '2030-01-02T15:00:00Z' }).length <= 75, true);
t('links compare without query, www or slash', normalizeLink('https://instagram.com/p/AbC?igsh=1'), normalizeLink('https://www.instagram.com/p/AbC/'));

/* ── a Reel made from a kit ────────────────────────────────── */
const KIT_TEXT = 'Pneu furado tem personalidade. Tem o que murcha de madrugada e tem o que espera a chuva.';
const kitCard = () => ({
  ...card({
    Origin: prop.select('Kit'), Status: prop.select('Draft'), Type: prop.select('Reel'),
    'Publish Date': prop.date('2030-03-18'), Caption: prop.longText(`${KIT_TEXT}\n\n#Pneu #Pedal`),
  }),
  created_time: '2030-03-17T21:00:00Z',
});
const kitPost = (id, more = {}) => makePost(id, { format: 'reel', caption: `${KIT_TEXT} Concorda?`, publishedAt: '2030-03-19T15:00:00Z', ...more });
{
  const n = fakeNotion([kitCard()]);
  const s = fakeStore({ posts: [kitPost('70')] });
  const r = await run(n, s);
  const [p] = n.pages;
  t('the kit card becomes the card of the post', [r.ok, r.summary.created, r.summary.updated, n.pages.length], [true, 0, 1, 1]);
  t('with id, status, link and the real date', [getRichText(p, 'IG Media ID'), getSelect(p, 'Status'), getUrl(p, 'Link'), getDate(p, 'Publish Date')],
    ['70', 'Published', 'https://www.instagram.com/p/x70/', '2030-03-19']);
  t('it stays a kit and keeps its caption', [getSelect(p, 'Origin'), getRichText(p, 'Caption').startsWith(KIT_TEXT)], ['Kit', true]);
  const writes = n.writes.length;
  await run(n, s);
  t('the next run changes nothing', n.writes.length, writes);
}
{
  const n = fakeNotion([kitCard()]);
  const r = await run(n, fakeStore({ posts: [kitPost('70'), kitPost('71')] }));
  t('one kit is never given to two posts', [r.summary.updated, r.summary.created, getRichText(n.pages[0], 'IG Media ID')], [1, 1, '70']);
}
{
  const n = fakeNotion([kitCard()]);
  const r = await run(n, fakeStore({ posts: [kitPost('70', { publishedAt: '2030-03-20T11:30:00Z' })] }));
  t('a fresh post waits, the publisher may be writing the id', [r.summary.tooNew, n.writes.length], [1, 0]);
}
{
  const n = fakeNotion([kitCard()]);
  n.onGet = () => { n.pages[0].properties['IG Media ID'] = card({ 'IG Media ID': prop.richText('99') }).properties['IG Media ID']; };
  await run(n, fakeStore({ posts: [kitPost('70')] }));
  t('a card that got an id meanwhile is left alone', n.writes.length, 0);
}

/* ── never a second card ───────────────────────────────────── */
{
  const n = fakeNotion([
    card({ 'IG Media ID': prop.richText(' 1 ') }),
    card({ Link: prop.url('https://instagram.com/p/x2?igsh=z') }),
    card({ Status: prop.select('Produced'), Caption: prop.longText('Legenda   do três') }),
  ]);
  const s = fakeStore({ posts: [makePost('1'), makePost('2'), makePost('3', { caption: 'legenda do três' }),
    makePost('4', { notionPageId: 'deleted-card' }), makePost('5', { origin: 'Pipeline' }),
    makePost('6', { publishedAt: '2030-03-20T11:30:00Z' })] });
  const r = await run(n, s);
  t('matched by id, link, caption; gone, pipeline and too new are left alone', [r.summary.created, n.pages.length], [0, 3]);
  t('each is reported', [r.summary.unlinkedMatch, r.summary.cardMissing, r.summary.pipelineNoCard, r.summary.tooNew], [1, 1, 1, 1]);
  t('a card matched by media id gets Origin and Link', [getSelect(n.pages[0], 'Origin'), getUrl(n.pages[0], 'Link')], ['Pipeline', 'https://www.instagram.com/p/x1/']);
  t('a card matched only by link gets no Origin', getSelect(n.pages[1], 'Origin'), null);
  t('the unlinked caption match is not written', n.writes.filter((w) => w.id === n.pages[2].id).length, 0);
}
{
  // Another run creates the card between this run's first query and its create.
  const n = fakeNotion();
  let queries = 0;
  n.onQuery = () => { if (++queries === 2) n.pages.push(card({ 'IG Media ID': prop.richText('1') })); };
  const r = await run(n, fakeStore({ posts: [makePost('1')] }));
  t('overlap: fresh check before create', [r.summary.created, n.pages.length], [0, 1]);
}
{
  const n = fakeNotion([card({ 'IG Media ID': prop.richText('1') }), card({ 'IG Media ID': prop.richText('1') })]);
  const r = await run(n, fakeStore({ posts: [makePost('1')] }));
  t('duplicates are reported, nothing written', [r.ok, r.summary.duplicates, n.writes.length], [false, 1, 0]);
}

/* ── nothing a person wrote is overwritten ─────────────────── */
{
  const n = fakeNotion([card({ 'IG Media ID': prop.richText('1'), Origin: prop.select('Kit'), Link: prop.url('https://example.com/mine'),
    'D7 Reach': prop.number(5), Tier: prop.select('Low'), Notes: prop.longText('minha nota') })]);
  const s = fakeStore({ posts: [makePost('1')], d7: { 1: { reach: 900, views: 1000, saved: 3, shares: null } }, removed: ['1'] });
  await run(n, s);
  const p = n.pages[0];
  t('kept', [getSelect(p, 'Origin'), getUrl(p, 'Link'), getNumber(p, 'D7 Reach'), getSelect(p, 'Tier')], ['Kit', 'https://example.com/mine', 5, 'Low']);
  t('empty D7 fields filled, unknown left empty', [getNumber(p, 'D7 Views'), getNumber(p, 'D7 Saves'), getNumber(p, 'D7 Shares')], [1000, 3, null]);
  t('removal appended after the note', getRichText(p, 'Notes').startsWith('minha nota\n\nRemovido do Instagram'), true);
  await run(n, s);
  t('removal noted once', getRichText(n.pages[0], 'Notes').match(/Removido do Instagram/g).length, 1);
}
{
  // A person fills a field while the run is under way.
  const n = fakeNotion([card({ 'IG Media ID': prop.richText('1') })]);
  n.onGet = (page) => { page.properties.Origin = { type: 'select', select: { name: 'Collaboration' } }; };
  await run(n, fakeStore({ posts: [makePost('1')] }));
  t('fresh read before update', getSelect(n.pages[0], 'Origin'), 'Collaboration');
}
{
  const n = fakeNotion();
  const s = fakeStore({ posts: [makePost('1')], removed: ['1'], returned: ['1'] });
  await run(n, s);
  t('a post that came back is not noted', getRichText(n.pages[0], 'Notes'), '');
}

/* ── tiers ─────────────────────────────────────────────────── */
const history = (count, reach = 100) => Array.from({ length: count }, (_, i) => ({ group: 'reel', origin: 'Jorge', reach, publishedAt: `2030-01-${String(i + 1).padStart(2, '0')}T12:00:00Z` }));
const me = (reach, extra = {}) => ({ group: 'reel', origin: 'Jorge', reach, publishedAt: '2030-02-20T12:00:00Z', ...extra });
t('top at twice', tierFor(me(200), history(8)), 'Top');
t('low at half', tierFor(me(50), history(8)), 'Low');
t('typical between', tierFor(me(199), history(8)), 'Typical');
t('fewer than 8', tierFor(me(500), history(7)), null);
t('other origin does not count', tierFor(me(500, { origin: 'Pipeline' }), history(20)), null);
t('other format does not count', tierFor(me(500, { group: 'static' }), history(20)), null);
t('later posts do not count', tierFor(me(500, { publishedAt: '2029-01-01T00:00:00Z' }), history(20)), null);
t('unknown reach', tierFor(me(null), history(20)), null);
t('unknown history reach is not zero', tierFor(me(100), [...history(7), ...history(5, null)]), null);
t('only the last 20', tierFor(me(100), [...history(10, 10000).map((h) => ({ ...h, publishedAt: '2029-01-01T00:00:00Z' })), ...history(20)]), 'Typical');
{
  const posts = Array.from({ length: 9 }, (_, i) => makePost(String(i + 1), { format: i % 2 ? 'carousel' : 'image', publishedAt: `2030-02-0${i + 1}T12:00:00Z` }));
  const d7 = Object.fromEntries(posts.map((p, i) => [p.mediaId, { reach: i === 8 ? 300 : 100 }]));
  const n = fakeNotion();
  await run(n, fakeStore({ posts, d7 }));
  t('tier written with D7 on creation', [getSelect(n.byMedia('9'), 'Tier'), getNumber(n.byMedia('9'), 'D7 Reach'), getSelect(n.byMedia('8'), 'Tier')], ['Top', 300, null]);
}

/* ── limit, dry run, failures, retries ─────────────────────── */
{
  const n = fakeNotion();
  const s = fakeStore({ posts: [makePost('1'), makePost('2'), makePost('3')] });
  t('limit', (await run(n, s, { limit: 2 })).summary.created, 2);
  t('a stopped run is finished by the next', [(await run(n, s)).summary.created, n.pages.length], [1, 3]);
}
{
  const n = fakeNotion();
  const lines = [];
  const code = await main(['--dry-run'], { request: n.request, databaseId: 'db', store: fakeStore({ posts: [makePost('1')] }), clock, sleep: async () => {}, interval: 0, log: (l) => lines.push(l), error: () => {} });
  t('dry run writes nothing and says what it would do', [code, n.writes.length, /create 1/.test(lines.join('\n'))], [0, 0, true]);
}
{
  const n = fakeNotion();
  n.failNext = [429, 503];
  const r = await run(n, fakeStore({ posts: [makePost('1')] }));
  t('429 and 5xx are retried', [r.ok, n.pages.length], [true, 1]);
}
{
  const n = fakeNotion();
  n.failAfterCreate = 502;
  await run(n, fakeStore({ posts: [makePost('1')] }));
  t('a create that landed but answered 502 is not sent twice', n.pages.length, 1);
}
{
  const n = fakeNotion();
  n.rejectMedia = '1';
  const errors = [];
  const code = await main([], { request: n.request, databaseId: 'db', store: fakeStore({ posts: [makePost('1'), makePost('2')] }), clock, sleep: async () => {}, interval: 0, lockFile: null, log: () => {}, error: (l) => errors.push(l) });
  t('one failure: the rest goes on, exit 1, Failed line', [code, n.pages.length, errors[0].startsWith('Failed:')], [1, 1, true]);
}
{
  const n = fakeNotion();
  const starts = [];
  let time = 0;
  const notion = createNotion({ request: async (...a) => { starts.push(time); return n.request(...a); }, databaseId: 'db', sleep: async (ms) => { time += ms; }, now: () => time });
  for (let i = 0; i < 4; i++) await notion.query();
  t('at most 3 requests a second', starts.every((s, i) => i < 3 || s - starts[i - 3] >= 1000), true);
}
t('bad --limit is refused', await main(['--limit', 'x'], { log: () => {}, error: () => {} }), 1);
done();
