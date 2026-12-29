/* Tests for the numbers behind the weekly review. All data here is invented. */
import { buildReview, compareWords, median, weekRanges } from './ig-review-stats.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};

/* weeks: Monday 2027-03-15 */
const now = new Date('2027-03-15T11:30:00Z');
t('week ranges', weekRanges(now), {
  week: '2027-03-15', first: '2027-03-08', last: '2027-03-14',
  cohortFirst: '2027-03-01', cohortLast: '2027-03-07', baseFirst: '2027-01-11',
});

t('median ignores unknown, never reads it as zero', median([null, 10, undefined, 30]), 20);
t('median of nothing is null', median([null]), null);
t('words', [200, 100, 140, 60, 50, 10, 300, 100].map((v, i) => compareWords(v, i === 7 ? null : 100)), [
  'o dobro da mediana', 'igual à mediana', 'acima da mediana', 'abaixo da mediana', 'metade da mediana',
  'menos da metade da mediana', 'cerca de 3 vezes a mediana', null]);
t('close is not equal', compareWords(105, 100), 'perto da mediana');
t('words with a zero median', [compareWords(3, 0), compareWords(0, 0)], ['acima da mediana', 'igual à mediana']);
t('words for unknown value', compareWords(null, 100), null);

/* fixtures */
const post = (id, day, format = 'reel', extra = {}) => ({
  mediaId: id, permalink: `https://instagram.com/p/${id}`, publishedAt: `${day}T15:00:00.000Z`, format,
  origin: 'Pipeline', caption: `Legenda ${id}\nresto`, ...extra,
});
const snap = (p, metrics, extra = {}) => ({ ...p, horizon: 'D7', ageHours: 170, backfilled: false, metrics, ...extra });
const m = (reach, extra = {}) => ({ reach, shares: 2, comments: 4, likes: 20, ...extra });

// Six reels in the reviewed week, three static posts earlier.
const week = [100, 200, 300, 400, 500, 600].map((reach, i) => snap(post(`w${i}`, `2027-03-0${i + 1}`), m(reach)));
const statics = [50, 60, 70].map((reach, i) => snap(post(`s${i}`, `2027-02-1${i}`, 'image', { origin: 'Jorge' }), m(reach)));
const tooOld = snap(post('old', '2027-01-10'), m(9999));
const labels = new Map([
  ['w0', { pillar: 'Cycling', objective: 'Authority', origin: 'Pipeline' }],
  ['w1', { pillar: 'Cycling', objective: 'Conversion', origin: 'Jorge' }],
  ['w2', { pillar: 'Technology', objective: 'Discovery', origin: null }],
]);
const d7 = [...week, ...statics, tooOld];
const review = buildReview({ now, posts: d7, d7, labels });

const reel = review.medians.byFormat.find((g) => g.key === 'Reel');
t('reel median over 8 weeks, older post left out', [reel.median, reel.n, reel.enough], [350, 6, true]);
const foto = review.medians.byFormat.find((g) => g.key === 'Foto');
t('small group shows its number and is marked', [foto.median, foto.n, foto.enough], [60, 3, false]);
t('pillar medians never mix Reel and static', review.medians.byPillar.map((g) => [g.key, g.kind, g.n]),
  [['Cycling', 'Reel', 2], ['Sem rótulo', 'Estático', 3], ['Sem rótulo', 'Reel', 3], ['Technology', 'Reel', 1]]);
t('Jorge against the pipeline within the same kind', review.medians.byOrigin.map((g) => [g.kind, g.key, g.n]),
  [['Reel', 'Jorge', 1], ['Reel', 'Pipeline', 5], ['Estático', 'Jorge', 3]]);

t('cohort is the week that completed 7 days', review.results.count, 6);
t('top 3 and bottom 3 by objective', [review.results.top.map((p) => p.mediaId), review.results.bottom.map((p) => p.mediaId)],
  [['w0', 'w5', 'w4'], ['w1', 'w2', 'w3']]);
t('permalinks kept', review.results.top[0].permalink, 'https://instagram.com/p/w0');
t('unlabelled is judged by reach and named', [review.results.top[1].objective, review.results.top[1].judged.map((j) => j.key)],
  [null, ['reach']]);
const byId = Object.fromEntries([...review.results.top, ...review.results.bottom].map((p) => [p.mediaId, p]));
t('discovery: reach and shares per reach', byId.w2.judged.map((j) => j.key), ['reach', 'sharesRate']);
t('authority: comments and likes per reach', byId.w0.judged.map((j) => [j.key, j.value]), [['commentsRate', 4], ['likesRate', 20]]);
t('conversion on a Reel: follows unknown, not zero', byId.w1.judged.map((j) => [j.key, j.value]), [['follows', null], ['profileActions', null]]);
t('title is the first caption line', byId.w0.title, 'Legenda w0');

/* a post with no reach is listed and never ranked */
const odd = buildReview({ now, posts: d7, d7: [...week.slice(0, 5), snap(post('nr', '2027-03-06'), { likes: 1 })], labels });
t('unknown reach is not ranked', [odd.results.rest.map((p) => p.mediaId), odd.results.bottom.length], [['nr'], 2]);

/* posts of the cohort without a 7-day reading */
const gap = buildReview({ now, posts: [...d7, post('lost', '2027-03-03')], d7, labels });
t('missing D7 is counted', gap.results.missing, 1);

/* LIFE is separate and only while D7 is young */
const life = [1000, 1100, 1200, 1300, 1400].map((reach, i) =>
  snap(post(`L${i}`, `2026-05-0${i + 1}`), m(reach), { horizon: 'LIFE', ageHours: 5000, backfilled: true }));
const young = buildReview({ now, posts: week, d7: week, life });
t('lifetime block while under 8 weeks', [young.d7Weeks, young.life.byFormat[0].median, young.life.byFormat[0].n], [1, 1200, 5]);
t('lifetime never enters D7 medians', young.medians.byFormat[0].median, 350);
const full = buildReview({ now, posts: d7, d7: [...week, snap(post('first', '2027-01-11'), m(1))], life });
t('no lifetime block after 8 weeks of D7', [full.d7Weeks, full.life], [8, null]);

/* stories, people, cost, inventory */
const extras = buildReview({
  now, posts: [post('a', '2027-03-09')], d7: [],
  stories: [
    { publishedAt: '2027-03-09T12:00:00Z', metrics: { reach: 40 } },
    { publishedAt: '2027-03-10T12:00:00Z', metrics: { reach: 60 } },
    { publishedAt: '2027-03-11T12:00:00Z', metrics: {} },
    { publishedAt: '2027-03-01T12:00:00Z', metrics: { reach: 999 } },
  ],
  dmSenders: [
    { day: '2027-02-01', senderHash: 'a' }, { day: '2027-03-09', senderHash: 'a' },
    { day: '2027-03-09', senderHash: 'b' }, { day: '2027-03-10', senderHash: 'b' }, { day: '2027-03-15', senderHash: 'c' },
  ],
  costs: [
    { at: '2027-03-09T10:00:00Z', job: 'photo-day', usd: 2 }, { at: '2027-03-10T10:00:00Z', job: 'photo-day', usd: 1.5 },
    { at: '2027-03-10T10:00:00Z', job: 'blog', usd: null }, { at: '2027-03-01T10:00:00Z', job: 'blog', usd: 50 },
    { at: '2027-03-15T10:00:00Z', job: 'blog', usd: 50 },
  ],
  inventory: [
    { day: '2027-03-08', items: [{ mediaId: 'x', sharedToFeed: 1 }, { mediaId: 'y', sharedToFeed: 1 }] },
    { day: '2027-03-11', items: [{ mediaId: 'x', sharedToFeed: 1 }, { mediaId: 'y', sharedToFeed: 1 }, { mediaId: 'z', sharedToFeed: 1 }] },
    { day: '2027-03-15', items: [{ mediaId: 'y', sharedToFeed: 0 }, { mediaId: 'a', sharedToFeed: 1 }] },
  ],
  capUsd: 3,
});
t('stories of the week', extras.stories, { count: 3, medianReach: 50, n: 2 });
t('people who wrote and how many are new', extras.dms, { people: 2, fresh: 1 });
t('cost by job, unknown counted', [extras.cost.total, extras.cost.unknown, extras.cost.byJob],
  [3.5, 1, [{ job: 'photo-day', usd: 3.5, unknown: 0 }, { job: 'blog', usd: null, unknown: 1 }]]);
t('inventory: published, removed, left the grid, showing', extras.inventory,
  { published: 2, removed: 2, leftGrid: 1, showing: 2, since: '2027-03-08' });
t('cost per published piece and cap', [extras.cost.perPiece, extras.cost.overCap, extras.cost.cap], [1.75, true, 3]);

const empty = buildReview({ now });
t('nothing at all: unknowns are null', [empty.stories.count, empty.stories.medianReach, empty.dms, empty.cost, empty.inventory, empty.life, empty.results.count],
  [0, null, null, null, null, null, 0]);
t('one inventory day only cannot give changes', buildReview({ now, inventory: [{ day: '2027-03-15', items: [] }] }).inventory, null);

const input = { now, posts: d7, d7, labels };
const before = JSON.stringify(input.d7);
buildReview(input);
t('inputs are not changed', JSON.stringify(input.d7), before);

console.log(`ig-review-stats: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
