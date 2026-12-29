/* Tests for the later sections of the weekly review, numbers and words. All data invented. */
import { buildReview, weekRanges } from './ig-review-stats.mjs';
import { buildExtras } from './ig-review-extras.mjs';
import { modelTable, renderEmail } from './ig-review-render.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const has = (name, text, part, want = true) => { const ok = text.includes(part) === want; ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: "${part}" ${want ? 'not in' : 'is in'}\n${text}`); };

const now = new Date('2027-03-15T11:30:00Z');   // a Monday; the week is 8 to 14 March
const ranges = weekRanges(now);
const post = (id, day, extra = {}) => ({ mediaId: id, permalink: `https://instagram.com/p/${id}`, publishedAt: `${day}T15:00:00.000Z`, format: 'reel', origin: 'Jorge', caption: `Post ${id}`, ...extra });
const snap = (p, reach) => ({ ...p, horizon: 'D7', ageHours: 170, backfilled: false, metrics: { reach, views: reach * 2 } });
const card = (origin, realElements = [], extra = {}) => ({ pillar: null, objective: null, origin, realElements, alertActions: [], url: 'https://www.notion.so/card', ...extra });
const nothing = { now, ranges, posts: [], d7: [], stories: [], labels: new Map(), contacts: [], kits: [], alerts: [] };
const email = (extras, account = { current: { bioTaps: 3 } }) => renderEmail({ ...buildReview({ now }), extras }, { account, advice: { recommendations: [], decision: null, note: null } });

/* ── what his posts have in them ───────────────────────────── */

// Five Reels with his face, five without; the pipeline's posts would double both sides.
const reach = (i, face) => (face ? 500 + i * 10 : 100 + i * 10);
const reels = [true, false].flatMap((face) => [0, 1, 2, 3, 4].map((i) => ({ face, row: snap(post(`${face ? 'f' : 'n'}${i}`, `2027-02-1${i}`), reach(i, face)) })));
const labels = new Map(reels.map(({ face, row }, i) => [row.mediaId, card(i % 2 ? 'Kit' : 'Jorge', ['Real photo or video', ...(face ? ['Face'] : [])])]));
const machine = snap(post('auto', '2027-02-20', { origin: 'Pipeline' }), 9999);
labels.set('auto', card('Pipeline', ['Real photo or video', 'Face']));
const blank = snap(post('blank', '2027-03-02'), 7777);
labels.set('blank', card('Jorge'));
const noCard = snap(post('nocard', '2027-03-03'), 8888);
const photo = snap(post('foto', '2027-02-21', { format: 'image' }), 50);
labels.set('foto', card('Jorge', ['Face']));

const { presence } = buildExtras({ ...nothing, d7: [...reels.map((r) => r.row), machine, blank, noCard, photo], labels });
const face = presence.comparisons.find((c) => c.name === 'Face' && c.kind === 'Reel');
t('only his own posts, with and without', [face.withIt, face.without, face.enough], [{ median: 520, n: 5 }, { median: 120, n: 5 }, true]);
t('in every post or in none: not listed', presence.comparisons.length, 1);
t('blank is not "no": left out and asked for', presence.unmarked, [{ title: 'Post blank', url: 'https://www.notion.so/card' }]);
t('a post without a card is not nagged about', presence.unmarked.some((x) => x.title.includes('nocard')), false);
t('exploratory until the end of February', [presence.exploratory, buildExtras({ ...nothing, now: new Date('2027-02-28T12:00:00Z') }).presence.exploratory], [false, true]);

const shown = email({ ...buildExtras(nothing), presence }).text;
has('both sides show how many posts', shown, 'Reels, seu rosto: alcance típico 520 (5 posts) com, 120 (5 posts) sem');
has('it does not claim a cause', shown, 'não a causa');
has('the card to complete is linked', shown, 'https://www.notion.so/card');

const few = buildExtras({ ...nothing, d7: reels.filter((_, i) => i !== 0).map((r) => r.row), labels }).presence;
const fewText = email({ ...buildExtras(nothing), presence: few }).text;
t('four posts on one side is not enough', few.comparisons[0].enough, false);
has('then only the counts are shown', fewText, 'seu rosto em Reels (4 com, 5 sem)');
has('and no median', fewText, 'alcance típico', false);
const collab = buildExtras({ ...nothing, d7: reels.map((r) => r.row), labels: new Map([...labels, ['f0', card('Collaboration', ['Face'])]]) }).presence;
t('a collaboration comes from Origin', collab.comparisons.find((c) => c.name === 'Collaboration').withIt.n, 1);
has('nothing marked yet', email(buildExtras(nothing)).text, 'Nenhum post seu marcado ainda.');

/* ── kits ──────────────────────────────────────────────────── */

const kit = (week, posted) => ({ week, posted });
const kits = [kit('2027-03-08', true), kit('2027-03-08', false), kit('2027-03-08', false), kit('2027-03-01', true), kit('2027-03-01', true), kit('2027-03-01', false)];
const withKits = { ...buildReview({ now }), extras: buildExtras({ ...nothing, kits }) };
has('kits filmed, with the week before', email(withKits.extras).text, 'Kits de Reel: 1 de 3 postados (semana anterior: 2 de 3)');
has('no kits that week', email(buildExtras(nothing)).text, 'nenhum entregue para a semana');
has('first line of the week', email(withKits.extras).text.split('A SEMANA\n')[1].split('\n')[0], 'Kits de Reel');
has('Claude sees the kits', modelTable(withKits, {}).numbersText, 'Kits de Reel: 1 de 3');
has('Claude does not see the element comparison', modelTable({ ...withKits, extras: { ...withKits.extras, presence } }, {}).text, 'seu rosto', false);

/* ── newsletter ────────────────────────────────────────────── */

const zero = email(buildExtras(nothing)).text;
has('a week with nobody still has the section', zero, 'Inscrições confirmadas na semana: 0');
has('with taps to compare', zero, 'Pelo link da bio: 0 (3 toques no link)');
has('what Instagram does not tell is said', zero, 'o Instagram não informa os toques');
has('no taps number is n/d, not zero', email(buildExtras(nothing), { current: {} }).text, 'toques no link: n/d');
const person = (source) => ({ created_at: '2027-03-09 10:00:00+00', unsubscribed: false, properties: { confirmed_at: { value: '2027-03-09' }, signup_source: { value: source } } });
const joined = email(buildExtras({ ...nothing, contacts: [person('instagram/bio/x'), person('google/cpc'), person('/')] })).text;
for (const line of ['confirmadas na semana: 3', 'Pelo link da bio: 1', 'Por outros links: 1 (google/cpc 1)', 'Origem desconhecida: 1']) has(line, joined, line);

/* ── alerts ────────────────────────────────────────────────── */

const alert = { mediaId: 'hit', level: 'alert', alertedAt: '2027-03-09T18:00:00.000Z', views: 5100, median: 1000, baselineCount: 10, ratio: 5.1, permalink: 'https://instagram.com/p/hit' };
const hit = post('hit', '2027-03-08');
const alertData = {
  ...nothing, alerts: [alert],
  posts: [hit, post('next', '2027-03-10'), post('late', '2027-03-13'), post('robot', '2027-03-10', { origin: 'Pipeline' }), post('before', '2027-03-07')],
  stories: [{ publishedAt: '2027-03-09T20:00:00Z', metrics: {} }, { publishedAt: '2027-03-10T20:00:00Z', metrics: {} }, { publishedAt: '2027-03-12T20:00:00Z', metrics: {} }],
  labels: new Map([['hit', card('Jorge', [], { alertActions: ['Comment pinned'] })]]),
};
const [seen] = buildExtras(alertData).alerts;
t('Stories and his own posts in the 48 hours after the alert', [seen.stories, seen.followUps, seen.open], [2, 1, false]);
t('ticked is done, the rest is unknown', [seen.pinned, seen.newsletter], ['done', 'unknown']);
const alertText = email(buildExtras(alertData)).text;
for (const part of ['5,1 vezes o seu normal (mediana de 1.000 visualizações em 10 posts)', '2 Stories, 1 post novo seu', 'Comentário fixado: sim', 'Newsletter citada: não marcado no card', 'Em 7 dias: ainda sem número']) has(part, alertText, part);
const skipped = buildExtras({ ...alertData, labels: new Map([['hit', card('Jorge', [], { alertActions: ['Newsletter mentioned', 'Skipped'] })]]) }).alerts[0];
t('"Skipped" is about what was not ticked', [skipped.pinned, skipped.newsletter], ['skipped', 'done']);

const at = (iso) => { const day = new Date(iso); return { now: day, ranges: weekRanges(day) }; };
const following = buildExtras({ ...alertData, ...at('2027-03-22T11:30:00Z'), d7: [snap(hit, 30_000)] }).alerts;
t('back the next week, with its 7 days', [following.length, following[0].d7.reach], [1, 30_000]);
t('and then gone', buildExtras({ ...alertData, ...at('2027-03-29T11:30:00Z') }).alerts, []);
has('no alert, no section', zero, 'POSTS EM ALTA', false);

/* ── unread, and before the switch ─────────────────────────── */

const unread = email(buildExtras({ now, ranges })).text;
for (const line of ['Kits de Reel: n/d', 'Inscrições: n/d', 'Alertas: n/d', 'Comparação: n/d']) has(`not read: ${line}`, unread, line);
const before = renderEmail({ ...buildReview({ now }), extras: null }, { account: {}, advice: { recommendations: [], decision: null, note: null } }).text;
for (const word of ['Kits de Reel', 'NEWSLETTER', 'O QUE APARECE']) has(`before the switch: no ${word}`, before, word, false);
t('no em dash', /[\u2014\u2015]/.test([shown, fewText, joined, alertText, unread].join('')), false);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
