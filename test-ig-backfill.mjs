/* Tests for the one-off backfill: LIFE snapshots with real age, safe to run twice. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { openStore } from './ig-store.mjs';
import { backfill, readExport, main } from './ig-backfill.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-backfill-'));
const NOW = new Date('2026-03-10T00:00:00Z');
const item = (id, timestamp, over = {}) => ({ id, timestamp, permalink: `https://example.com/${id}`, caption: id, media_type: 'IMAGE', media_product_type: 'FEED', origin: 'manual', insights: { reach: 10 }, ...over });
const items = [
  item('a', '2026-03-01T00:00:00+0000', { origin: 'pipeline' }),
  item('b', '2026-02-01T00:00:00+0000', { media_type: 'VIDEO', media_product_type: 'REELS' }),
  item('old', '2025-06-01T00:00:00+0000'),
  item('blank', '2026-03-02T00:00:00+0000', { insights: {} }),
];
const file = path.join(tmp, 'export.json');
fs.writeFileSync(file, JSON.stringify(items));

t('reads a plain array', readExport(file, { takenAt: '2026-03-05T00:00:00Z' }).takenAt, '2026-03-05T00:00:00.000Z');
const wrapped = path.join(tmp, 'wrapped.json');
fs.writeFileSync(wrapped, JSON.stringify({ pulledAt: '2026-03-04T00:00:00Z', posts: items }));
t('uses pulledAt when the export has it', readExport(wrapped).takenAt, '2026-03-04T00:00:00.000Z');
fs.utimesSync(file, new Date('2026-03-06T00:00:00Z'), new Date('2026-03-06T00:00:00Z'));
t('otherwise the file date', readExport(file).takenAt, '2026-03-06T00:00:00.000Z');

const store = openStore(path.join(tmp, 'ig-metrics.db'), { clock: () => NOW });
const run = (over = {}) => backfill({ since: '2026-01-01', store, fromFile: file, takenAt: '2026-03-05T00:00:00Z', clock: () => NOW, log: () => {}, ...over });

const dry = await run({ dryRun: true });
t('dry run writes nothing', [store.posts().length, store.runs().length, dry.summary.saved], [0, 0, 2]);

const first = await run();
t('saved', [first.ok, first.summary.saved, first.summary.noInsights], [true, 2, 1]);
t('since is respected', store.posts().map((p) => p.mediaId).sort(), ['a', 'b', 'blank']);
const snaps = store.snapshots({ horizon: 'LIFE' });
t('real age, backfilled', snaps.map((s) => [s.mediaId, s.ageHours, s.backfilled]).sort(), [['a', 96, true], ['b', 768, true]]);
t('origins mapped', Object.fromEntries(store.posts().map((p) => [p.mediaId, p.origin]).sort()), { a: 'Pipeline', b: 'Jorge', blank: 'Jorge' });
t('no other horizon', store.snapshots({ includeMissed: true }).every((s) => s.horizon === 'LIFE'), true);
store.upsertPost({ mediaId: 'b', origin: 'Kit' });
const second = await run();
t('second run adds nothing', [second.summary.saved, store.snapshots({ includeMissed: true }).length, store.posts().length], [0, 2, 3]);
t('a known origin is not overwritten', store.posts().find((p) => p.mediaId === 'b').origin, 'Kit');

/* from the API */
{
  const api = openStore(path.join(tmp, 'api.db'), { clock: () => NOW });
  const calls = [];
  const graphCall = async (_m, p, params) => {
    calls.push(p);
    if (p === '/me/media') return { data: [item('n', '2026-03-09T00:00:00+0000'), item('dead', '2026-03-08T00:00:00+0000'), item('bad', '2026-03-07T00:00:00+0000'), item('o', '2025-01-01T00:00:00+0000')], paging: { cursors: { after: '1' }, next: 'x' } };
    if (p.startsWith('/dead')) throw new Error('Unsupported get request. Object with ID does not exist');
    if (p === '/bad/insights') throw new Error('OAuthException: broken');
    return { data: params.metric.split(',').map((name) => ({ name, values: [{ value: 3 }] })) };
  };
  const notion = { databaseId: 'db', queryDatabase: async () => [{ id: 'pg', properties: { 'IG Media ID': { rich_text: [{ plain_text: 'n' }] } } }] };
  const deps = { since: '2026-01-01', store: api, graphCall, notion, token: 'x', clock: () => NOW, sleep: async () => {}, log: () => {} };
  const r = await backfill(deps);
  t('stops paging at the date', calls.filter((c) => c === '/me/media').length, 1);
  t('partial failure', [r.ok, r.summary.saved, r.summary.gone], [false, 1, 1]);
  t('saved with real age', api.snapshots({ horizon: 'LIFE' }).map((s) => [s.mediaId, s.ageHours, s.origin, s.notionPageId]), [['n', 24, 'Pipeline', 'pg']]);
  const before = calls.length;
  await backfill(deps);
  t('a second run does not re-read what is saved', calls.slice(before).includes('/n/insights'), false);
  api.close();
}

const errors = [];
t('--since is required', await main([], { error: (m) => errors.push(m), log: () => {} }), 1);
t('clear message', /^Failed: .*--since/.test(errors[0]), true);
t('bad date refused', await main(['--since', 'ontem'], { error: () => {}, log: () => {} }), 1);
t('missing file is a failure', await main(['--since', '2026-01-01', '--from-file', path.join(tmp, 'none.json')], { store, error: () => {}, log: () => {} }), 1);

store.close();
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
