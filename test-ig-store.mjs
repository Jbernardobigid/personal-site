/* Tests for the SQLite store: idempotency, inventory diffs, backup and restore.
   Everything runs in a temporary folder. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, spDay, SCHEMA_VERSION } from './ig-store.mjs';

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-store-'));
const file = path.join(tmp, 'ig-metrics.db');
let now = new Date('2026-03-10T12:00:00Z');
const store = openStore(file, { clock: () => now });

t('São Paulo day before 03:00 UTC is the previous day', spDay('2026-03-10T02:59:59Z'), '2026-03-09');
t('São Paulo day from 03:00 UTC', spDay('2026-03-10T03:00:00Z'), '2026-03-10');

/* posts */
const post = { mediaId: 'a', permalink: 'https://example.com/a', publishedAt: '2026-03-01T10:00:00+0000', format: 'image', origin: 'Pipeline', caption: "O'Brien ; DROP TABLE posts; 🚴", notionPageId: 'n1' };
store.upsertPost(post);
store.upsertPost(post);
t('upsert twice keeps one row', store.posts().length, 1);
t('dates are normalised to ISO UTC', store.posts()[0].publishedAt, '2026-03-01T10:00:00.000Z');
t('special characters survive', store.posts()[0].caption, post.caption);
store.upsertPost({ mediaId: 'a', origin: null, caption: 'nova', notionPageId: undefined });
t('unknown origin does not erase the known one', store.posts()[0].origin, 'Pipeline');
t('page id kept', store.posts()[0].notionPageId, 'n1');
t('new caption applied', store.posts()[0].caption, 'nova');
store.upsertPost({ mediaId: 'b', publishedAt: '2026-02-01T10:00:00Z', format: 'reel', origin: 'Jorge' });
t('posts since', store.posts({ since: '2026-02-15T00:00:00Z' }).map((p) => p.mediaId), ['a']);
throws('a post needs an id', () => store.upsertPost({}), /mediaId/);

/* snapshots */
const snap = { mediaId: 'a', horizon: 'D1', takenAt: '2026-03-02T10:00:00Z', ageHours: 24, metrics: { reach: 100 }, backfilled: false };
t('first save inserts', store.saveSnapshot(snap), true);
t('second save adds nothing', store.saveSnapshot({ ...snap, metrics: { reach: 999 } }), false);
t('first reading wins', store.snapshots({ horizon: 'D1' })[0].metrics, { reach: 100 });
store.saveSnapshot({ ...snap, mediaId: 'b', horizon: 'D1', metrics: { missed: true } });
t('missed readings are left out by default', store.snapshots({ horizon: 'D1' }).map((s) => s.mediaId), ['a']);
t('missed readings on request', store.snapshots({ horizon: 'D1', includeMissed: true }).length, 2);
t('filter by origin', store.snapshots({ origin: 'Jorge', includeMissed: true }).map((s) => s.mediaId), ['b']);
t('since filters on publish date', store.snapshots({ since: '2026-02-15T00:00:00Z', includeMissed: true }).map((s) => s.mediaId), ['a']);
t('backfilled is a boolean', store.snapshots({ horizon: 'D1' })[0].backfilled, false);
for (const h of ['H04', 'H48', 'D3', 'D7', 'D28', 'LIFE']) t(`horizon ${h} accepted`, store.saveSnapshot({ ...snap, horizon: h }), true);
for (const h of ['H02', 'H52', 'H4', 'D2', '']) throws(`horizon "${h}" refused`, () => store.saveSnapshot({ ...snap, horizon: h }), /horizon/);
throws('metrics must be an object', () => store.saveSnapshot({ ...snap, mediaId: 'z', metrics: null }), /metrics/);

/* account, stories, dms, costs, runs */
store.saveAccountDay({ day: '2026-03-09', followers: 1000, reach: 500 });
store.saveAccountDay({ day: '2026-03-09', followers: 1001, newsletterActive: 10 });
t('account day: one row, partial update keeps the rest', store.accountDays().map((a) => [a.day, a.followers, a.reach, a.newsletterActive]), [['2026-03-09', 1001, 500, 10]]);
store.saveStory({ mediaId: 's', publishedAt: '2026-03-10T08:00:00Z', takenAt: '2026-03-10T12:00:00Z', metrics: { reach: 20 } });
store.saveStory({ mediaId: 's', publishedAt: '2026-03-10T08:00:00Z', takenAt: '2026-03-10T09:00:00Z', metrics: { reach: 5 } });
t('story keeps the latest reading', store.stories().map((s) => s.metrics.reach), [20]);
store.saveDmSender({ day: '2026-03-10', senderHash: 'h1' });
store.saveDmSender({ day: '2026-03-10', senderHash: 'h1' });
store.saveDmSender({ day: '2026-03-01', senderHash: 'h2' });
t('dm senders are unique per day', store.dmSenders({ since: '2026-03-05' }), [{ day: '2026-03-10', senderHash: 'h1' }]);
const cost = { at: '2026-03-10T10:00:00Z', job: 'j', provider: 'p', model: null, kind: 'text', usd: 0.5, ref: null };
store.saveCost(cost);
store.saveCost(cost);
t('same cost twice counts once', store.costs().length, 1);
store.saveCost({ ...cost, ref: 'other' });
t('different ref is a different cost', store.costs({ since: '2026-03-10T00:00:00Z' }).length, 2);
store.saveRun({ job: 'ig-collect', startedAt: '2026-03-10T10:00:00Z', ok: false, detail: { failures: ['x'] } });
store.saveRun({ job: 'ig-collect', startedAt: '2026-03-10T10:00:00Z', ok: true, detail: 'fine' });
t('a run is recorded once', store.runs().map((r) => [r.ok, r.detail]), [[true, 'fine']]);

/* inventory */
const items = (...ids) => ids.map((mediaId) => ({ mediaId, sharedToFeed: true }));
t('first inventory has nothing to compare', store.saveInventory({ day: '2026-03-08', items: items('a', 'b', 'c') }), { added: [], removed: [], leftGrid: [] });
const next = { day: '2026-03-09', items: [{ mediaId: 'a', sharedToFeed: false }, { mediaId: 'c', sharedToFeed: null }, { mediaId: 'd', sharedToFeed: true }] };
t('diff against the previous day', store.saveInventory(next), { added: ['d'], removed: ['b'], leftGrid: ['a'] });
t('same day again gives the same diff', store.saveInventory(next), { added: ['d'], removed: ['b'], leftGrid: ['a'] });
t('has inventory', [store.hasInventory('2026-03-09'), store.hasInventory('2026-03-10')], [true, false]);
throws('a bad item leaves nothing half written', () => store.saveInventory({ day: '2026-03-10', items: [{ mediaId: 'a' }, {}] }), /mediaId/);
t('rolled back', store.hasInventory('2026-03-10'), false);

/* backup */
const backups = path.join(tmp, 'backups');
fs.mkdirSync(backups);
const strangers = ['notes.txt', 'ig-metrics.db', 'ig-metrics-2000-01-01.db.bak', 'other-2000-01-01.db'];
for (const f of strangers) fs.writeFileSync(path.join(backups, f), 'keep me');
for (let d = 1; d <= 5; d++) {
  now = new Date(`2026-03-0${d}T12:00:00Z`);
  store.backup(backups, 3);
}
const dated = fs.readdirSync(backups).filter((f) => !strangers.includes(f)).sort();
t('keeps the newest N', dated, ['ig-metrics-2026-03-03.db', 'ig-metrics-2026-03-04.db', 'ig-metrics-2026-03-05.db']);
t('other files untouched', strangers.every((f) => fs.existsSync(path.join(backups, f))), true);
const copy = store.backup(backups, 3);
t('same day twice overwrites', fs.readdirSync(backups).filter((f) => !strangers.includes(f)).length, 3);
const restored = openStore(copy);
t('restored copy has the posts', restored.posts().length, 2);
t('restored copy has the snapshots', restored.snapshots({ includeMissed: true }).length, store.snapshots({ includeMissed: true }).length);
restored.close();
throws('keep must be at least 1', () => store.backup(backups, 0), /keep/);

/* schema */
store.close();
const raw = new DatabaseSync(file);
t('schema version stored', raw.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
t('WAL mode', raw.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
raw.close();
const again = openStore(file);
t('reopening keeps the data', again.posts().length, 2);
again.close();
const ro = openStore(file, { readOnly: true });
t('read only reads', ro.posts().length, 2);
throws('read only refuses writes', () => ro.saveDmSender({ day: '2026-03-10', senderHash: 'x' }), /readonly|read-only/i);
ro.close();
const newer = new DatabaseSync(file);
newer.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
newer.close();
throws('a newer schema is refused', () => openStore(file), /newer/);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
