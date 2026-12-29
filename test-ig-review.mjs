/* Tests for the weekly review email: wording, the check on Claude's numbers, sending once. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildReview } from './ig-review-stats.mjs';
import { renderEmail, modelTable } from './ig-review-render.mjs';
import { checkAdvice, gatherData, main, readInventory, runReview } from './ig-review.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const has = (name, text, part, want = true) => t(name, text.includes(part), want);

const now = new Date('2027-03-15T11:30:00Z');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-review-'));

const post = (id, day, extra = {}) => ({
  mediaId: id, permalink: `https://instagram.com/p/${id}`, publishedAt: `${day}T15:00:00.000Z`, format: 'reel',
  origin: 'Pipeline', caption: `Post ${id}`, ...extra,
});
const d7 = [100, 200, 300, 400, 500, 1000].map((reach, i) => ({
  ...post(`w${i}`, `2027-03-0${i + 1}`, i === 0 ? { caption: '<script>alert("x")</script> & 777 km — fim' } : {}),
  horizon: 'D7', ageHours: 170, backfilled: false, metrics: { reach, shares: 3, comments: 4, likes: 20 },
}));
const small = { ...post('f1', '2027-03-02', { format: 'image' }), horizon: 'D7', ageHours: 170, backfilled: false, metrics: { reach: 8888 } };
const review = buildReview({ now, posts: [...d7, small], d7: [...d7, small], capUsd: 5, costs: [{ at: '2027-03-09T10:00:00Z', job: 'photo-day', usd: 6 }] });
const account = { current: { reach: 2000, profileVisits: 50, bioTaps: null, follows: 10, unfollows: 2 }, previous: { reach: 1000 } };

/* the email */
const advice = { recommendations: [{ action: 'Repetir o formato.', why: 'Alcance de 1.000.', numbers: ['1.000'], posts: ['P1'] }], decision: null, note: null };
const mail = renderEmail(review, { account, advice, problems: [] });
has('cost cap warning at the top', mail.text.split('\n').slice(0, 5).join('\n'), 'acima do limite de US$ 5,00');
has('subject names the week', mail.subject, '08/03 a 14/03');
has('subject flags the cost', mail.subject, 'custo acima do limite');
has('comparison in words', mail.text, 'cerca de 3 vezes a mediana');
has('small sample is marked', mail.text, 'Foto: 8.888 (1 post, pouco)');
has('unknown is n/d', mail.text, 'Toques no link da bio: n/d');
has('account compared with the week before', mail.text, 'Alcance da conta: 2.000 (o dobro da semana anterior)');
has('permalink in the text', mail.text, 'https://instagram.com/p/w5');
has('no decision block without a decision', mail.text, 'DECISÃO PARA VOCÊ', false);
has('decision block when there is one', renderEmail(review, { account, advice: { ...advice, decision: 'Cortar o post de foto?' }, problems: [] }).text, 'DECISÃO PARA VOCÊ');
t('no em dash anywhere', /[\u2014\u2015]/.test(mail.text + mail.html + mail.subject), false);
t('captions are escaped in HTML', [mail.html.includes('<script>'), mail.html.includes('&lt;script&gt;'), mail.html.includes('&amp; 777')], [false, true, true]);
t('no external resources', /src=|@import|url\(|<link/i.test(mail.html), false);
has('problems are named', renderEmail(review, { account, advice, problems: ['custos: disco cheio'] }).text, 'custos: disco cheio');
const hostile = buildReview({ now, d7: [{ ...d7[0], permalink: 'javascript:alert(1)' }] });
has('only https links become links', renderEmail(hostile, { account, advice, problems: [] }).html, 'href="javascript', false);

/* what the model sees */
const table = modelTable(review, account);
has('small medians are not shown to the model', table.text.split('Medianas')[1], '8.888', false);
has('but the small group is named', table.text, 'Foto: poucos posts (n=1), sem conclusão');
has('captions do not count as numbers', table.numbersText, '777', false);
t('post ids', [table.posts.length, table.posts[0].id], [7, 'P1']);

/* checking what Claude wrote */
const rec = (over) => ({ action: 'Fazer mais Reels.', why: 'Alcance de 1.000 no melhor.', numbers: ['1.000'], posts: ['P1'], ...over });
const check = (recs, decision = null) => checkAdvice({ recommendations: recs, decision }, table);
t('a grounded recommendation passes', check([rec()]).recommendations.length, 1);
t('1000 and 1.000 are the same number', check([rec({ why: 'Alcance de 1000.', numbers: ['1000'] })]).recommendations.length, 1);
for (const [name, over] of [
  ['an invented number in the text', { why: 'Alcance de 1.000, 45% a mais.' }],
  ['an invented cited number', { numbers: ['4321'] }],
  ['a number only a caption has', { why: 'Foram 777 km.', numbers: ['777'] }],
  ['no number at all', { why: 'Porque sim.', numbers: [] }],
  ['an unknown post', { posts: ['P99'] }],
  ['a quoted title that does not exist', { why: 'Como em "Pedal inventado", 1.000.' }],
  ['an unknown link', { why: '1.000 em https://instagram.com/p/nope' }],
  ['a comparison the table never made', { why: 'O triplo, 1.000.' }],
  ['post ids leaking into the text', { action: 'Repetir o P1.' }],
]) t(`dropped: ${name}`, [check([rec(over)]).recommendations.length, check([rec(over)]).dropped], [0, 1]);
t('"cannot conclude yet" needs no number', check([rec({ action: 'Ainda não dá para concluir sobre fotos.', why: 'Há poucos posts.', numbers: [], posts: [] })]).recommendations.length, 1);
t('at most three', check([rec(), rec(), rec(), rec()]).recommendations.length, 3);
t('invented decision is dropped', check([rec()], 'Gastar US$ 999?').decision, null);
t('grounded decision is kept', check([rec()], 'Repetir o de 1.000?').decision, 'Repetir o de 1.000?');
t('em dashes are removed', check([rec({ action: 'Fazer mais — sempre.' })]).recommendations[0].action, 'Fazer mais, sempre.');
t('a reply in the wrong shape is rejected', (() => { try { checkAdvice({}, table); return 'ok'; } catch { return 'threw'; } })(), 'threw');

/* the run */
function world(over = {}) {
  const w = { sent: [], asked: [], logs: [] };
  const store = {
    posts: () => d7, snapshots: ({ horizon }) => (horizon === 'D7' ? d7 : []), stories: () => [], dmSenders: () => [], costs: () => [],
    runs: () => [{ job: 'ig-collect', startedAt: '2027-03-15T08:00:00.000Z', ok: true }], close: () => {},
  };
  w.deps = {
    now, stateFile: path.join(tmp, `state-${Math.random()}.json`), dryRun: false, log: (l) => w.logs.push(l),
    openStore: async () => store, readInventory: async () => [], readFallbackCosts: () => [],
    notion: { databaseId: 'db', queryDatabase: async () => [] },
    readContacts: async () => [], readAlerts: () => [],
    creds: { token: 'TOKEN', igUserId: '1' },
    graph: async (method, p, q) => (q.metric === 'follows_and_unfollows'
      ? { data: [{ name: q.metric, total_value: { breakdowns: [{ results: [] }] } }] }
      : { data: [{ name: q.metric, total_value: { value: 100 } }] }),
    askClaude: async (request) => { w.asked.push(request); return { recommendations: [rec()], decision: null }; },
    sendEmail: async (m) => { w.sent.push(m); },
    ...over,
  };
  return w;
}
const state = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null);

const ok = world();
const first = await runReview(ok.deps);
t('sends once, no problems', [first.sent, first.problems, ok.sent.length], [true, [], 1]);
t('marked after sending', Object.keys(state(ok.deps.stateFile).weeks), ['2027-03-15']);
t('idempotency key per week', ok.sent[0].idempotencyKey, 'ig-review-2027-03-15');
t('the model gets the table and nothing else', Object.keys(ok.asked[0]).sort(), ['schema', 'system', 'table']);
const again = await runReview(ok.deps);
t('never twice in a week, and Claude is not paid again', [again.sent, ok.sent.length, ok.asked.length], [false, 1, 1]);

const refused = world({ sendEmail: async () => { throw new Error('Resend HTTP 500'); } });
const notSent = await runReview(refused.deps);
t('not marked when Resend refuses', [notSent.sent, state(refused.deps.stateFile), notSent.problems.at(-1).includes('Resend HTTP 500')], [false, null, true]);

const noClaude = world({ askClaude: async () => { throw new Error('overloaded'); } });
const without = await runReview(noClaude.deps);
t('Claude failing still sends', [without.sent, without.problems.length], [true, 1]);
has('and the email says so', noClaude.sent[0].text, 'Sem recomendações nesta semana');

const broken = world({
  openStore: async () => { throw new Error('no node:sqlite'); },
  notion: { databaseId: 'db', queryDatabase: async () => { throw new Error('Notion 503'); } },
  graph: async () => { throw new Error('bad TOKEN'); },
});
const bare = await runReview(broken.deps);
t('everything broken still sends and names it', [bare.sent, bare.problems.length >= 3, broken.sent[0].text.includes('no node:sqlite'), broken.sent[0].text.includes('Notion 503')], [true, true, true, true]);
t('the token never reaches the email', broken.sent[0].text.includes('TOKEN'), false);
t('no data: Claude is not asked', broken.asked.length, 0);

const stale = world();
const staleStore = await stale.deps.openStore();
const quiet = await runReview({ ...stale.deps, openStore: async () => ({ ...staleStore, runs: () => [] }) });
has('a silent collector is named', quiet.problems.join(), 'coletor');

const corrupt = world();
fs.writeFileSync(corrupt.deps.stateFile, '{oops');
let refusedToSend = '';
try { await runReview(corrupt.deps); } catch (e) { refusedToSend = e.message; }
t('an unreadable state file stops instead of risking a second email', [refusedToSend.includes('state'), corrupt.sent.length], [true, 0]);

const htmlPath = path.join(tmp, 'out.html');
const dry = world({ dryRun: true, htmlPath, sendEmail: async () => { throw new Error('must not send'); } });
const preview = await runReview(dry.deps);
t('dry run: html written, nothing sent, no state', [preview.sent, preview.problems, fs.existsSync(htmlPath), state(dry.deps.stateFile)], [false, [], true, null]);
has('dry run prints the text', dry.logs.join('\n'), 'Revisão do Instagram');

/* notion labels reach the numbers */
const labelled = world({ notion: { databaseId: 'db', queryDatabase: async () => [{ properties: {
  'IG Media ID': { rich_text: [] }, Link: { url: 'https://instagram.com/p/w1' },
  Pillar: { select: { name: 'Cycling' } }, Objective: { select: { name: 'Authority' } }, Origin: { select: { name: 'Jorge' } } } }] } });
const data = await gatherData(labelled.deps);
const { pillar, objective, origin } = data.input.labels.get('https://instagram.com/p/w1');
t('cards without a media id are matched by link', [pillar, objective, origin], ['Cycling', 'Authority', 'Jorge']);

/* the sections of ig-review-extras.mjs */
const text = (s) => ({ type: 'rich_text', rich_text: s ? [{ plain_text: s }] : [] });
const kitCard = (name, mediaId) => ({ properties: { Name: { type: 'title', title: [{ plain_text: name }] }, 'IG Media ID': text(mediaId) } });
const tick = (...names) => ({ type: 'multi_select', multi_select: names.map((name) => ({ name })) });
const queryDatabase = async (_, filter) => (filter.title
  ? [kitCard('kit-2027-03-08-humor-1', 'w1'), kitCard('kit-2027-03-08-tips-2', '')].filter((c) => c.properties.Name.title[0].plain_text.startsWith(filter.title.starts_with))
  : [{ url: 'https://www.notion.so/w2', properties: { 'IG Media ID': text('w2'), Origin: { select: { name: 'Jorge' } }, 'Real Elements': tick('Face'), 'Alert Actions': tick('Comment pinned') } }]);
const contact = { created_at: '2027-03-09 10:00:00+00', unsubscribed: false, properties: { confirmed_at: { value: '2027-03-09' }, signup_source: { value: 'instagram/bio' } } };
const extra = world({ notion: { databaseId: 'db', queryDatabase }, readContacts: async () => [contact],
  readAlerts: () => [{ mediaId: 'w2', alertedAt: '2027-03-09T12:00:00Z', ratio: 6, median: 100, baselineCount: 10, permalink: 'https://instagram.com/p/w2' }] });
await runReview(extra.deps);
for (const part of ['Kits de Reel: 1 de 2 postados', 'Pelo link da bio: 1', '6 vezes o seu normal', 'Comentário fixado: sim', 'seu rosto', ]) has(`in the email: ${part}`, extra.sent[0].text, part, part !== 'seu rosto');
const partial = world({ readContacts: async () => { throw new Error('Resend 500'); } });
const partialRun = await runReview(partial.deps);
t('one unreadable part: sent, named, and n/d', [partialRun.sent, partialRun.problems, partial.sent[0].text.includes('Inscrições: n/d')], [true, ['inscrições na newsletter: Resend 500'], true]);
const firstWeek = world({ now: new Date('2027-01-04T11:25:00Z'), readContacts: async () => { throw new Error('must not be read'); }, readAlerts: () => { throw new Error('must not be read'); } });
await runReview(firstWeek.deps);
t('the review of 4 January reads and shows none of it', [/must not/.test(firstWeek.sent[0].text), /Kits de Reel|NEWSLETTER|O QUE APARECE/.test(firstWeek.sent[0].text)], [false, false]);

/* reading the real database file */
const { openStore } = await import('./ig-store.mjs');
const dbFile = path.join(tmp, 'ig-metrics.db');
const db = openStore(dbFile);
db.saveInventory({ day: '2027-03-08', items: [{ mediaId: 'x', sharedToFeed: true }] });
db.saveInventory({ day: '2027-03-09', items: [] });
db.close();
t('inventory read back, empty days included', await readInventory(dbFile, '2027-03-01'),
  [{ day: '2027-03-08', items: [{ mediaId: 'x', sharedToFeed: 1 }] }, { day: '2027-03-09', items: [] }]);

/* the real store, opened read only, has the method names and shapes this job expects */
const rw = openStore(dbFile);
rw.upsertPost(post('real', '2027-03-03'));
rw.saveSnapshot({ mediaId: 'real', horizon: 'D7', takenAt: '2027-03-10T15:00:00Z', ageHours: 168, metrics: { reach: 123 } });
rw.saveRun({ job: 'ig-collect', startedAt: '2027-03-15T08:00:00Z', ok: true });
rw.close();
const real = await gatherData({ ...world().deps, openStore: async () => openStore(dbFile, { readOnly: true }),
  readInventory: () => readInventory(dbFile, '2027-03-01') });
t('real store: read cleanly', [real.problems, real.input.d7.map((r) => [r.mediaId, r.metrics.reach])], [[], [['real', 123]]]);

/* exit codes */
const errors = [];
const exit = (deps) => main(['--dry-run'], { ...deps, error: (l) => errors.push(l) });
t('exit 0 when complete', await exit(world().deps), 0);
t('exit 1 when something is missing', await exit(world({ askClaude: async () => { throw new Error('x'); } }).deps), 1);
has('with a Failed line', errors.join('\n'), 'Failed:');
t('--html needs a path', await main(['--dry-run', '--html'], { error: () => {} }), 1);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`ig-review: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
