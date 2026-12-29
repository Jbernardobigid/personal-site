/* Tests for the weekly email job: the numbers it reports, reruns, and partial failures. */
import { buildDigest, countPublishedSince, countSubscribers, estimateRemoved, mergeEntry, notionProperties, previousEntry, runWeekly, upsertHistory } from './ig-insights.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const rejects = async (name, run, re) => {
  try { await run(); fail++; console.log(`FAIL ${name}: did not throw`); }
  catch (e) { const ok = re.test(e.message); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: ${e.message}`); }
};

/* subscribers: every page, and only active contacts */
const pages = { first: { data: [{ id: 'a' }, { id: 'b', unsubscribed: true }], has_more: true }, b: { data: [{ id: 'c' }], has_more: false } };
const fetchJson = async (url) => pages[new URL(url).searchParams.get('after') ?? 'first'];
t('subscribers across pages', await countSubscribers({ fetchJson, audienceId: 'x' }), 2);
await rejects('an endless list is an error, not a wrong count', () => countSubscribers({ audienceId: 'x', fetchJson: async () => ({ data: [{ id: 'z' }], has_more: true }) }), /partial count/);

/* published since the previous run */
const creds = { token: 'T', igUserId: '1' };
const media = async (m, p, q) => q.after
  ? { data: [{ id: '3', timestamp: '2026-03-03T10:00:00+0000' }, { id: '4', timestamp: '2026-02-20T10:00:00+0000' }], paging: { cursors: { after: 'z' }, next: 'more' } }
  : { data: [{ id: '1', timestamp: '2026-03-08T10:00:00+0000' }, { id: '2', timestamp: '2026-03-05T10:00:00+0000' }], paging: { cursors: { after: 'k' }, next: 'more' } };
t('published stops at the previous run', await countPublishedSince({ graph: media, creds, sinceIso: '2026-03-02T08:07:00-03:00' }), 3);
t('removed = expected minus showing', estimateRemoved({ prev: { posts: 100 }, posts: 101, published: 3 }), 2);
t('removed is never negative', estimateRemoved({ prev: { posts: 100 }, posts: 105, published: 3 }), 0);
t('removed unknown without a previous week', estimateRemoved({ prev: null, posts: 105, published: 3 }), null);

/* history */
const legacy = [{ date: '2026-02-23', followers: 50, posts: 100, profileViews: 3 }, { date: '2026-03-02', followers: 52, posts: 100, profileViews: 4 }];
t('previous week found in old entries without a week field', previousEntry(legacy, '2026-03-09').date, '2026-03-02');
t('a rerun does not compare the week with itself', previousEntry(legacy, '2026-03-02').date, '2026-02-23');
t('merge fills gaps and keeps first readings', mergeEntry({ followers: 52, reach7d: null }, { followers: 60, reach7d: 9 }), { followers: 52, reach7d: 9 });
t('upsert replaces the week', upsertHistory(legacy, { week: '2026-03-02', date: '2026-03-02', followers: 1 }).map((e) => e.followers), [50, 1]);
t('Notion: unknown numbers are left out, the old column is never written', Object.keys(notionProperties({ date: '2026-03-02', followers: 1, reach7d: null, profileVisits7d: 0 })), ['Week Of', 'Date', 'Followers', 'Profile Visits 7d']);

/* digest */
const entry = { week: '2026-03-09', username: 'x', followers: 55, posts: 102, published: 3, removed: 1, reach7d: 500, profileVisits7d: null, follows7d: 6, unfollows7d: 3, bioTaps7d: 2, newsletterSubs: 10 };
const mail = buildDigest(entry, { followers: 52, reach7d: 500 });
t('digest names the week it covers', mail.text.includes('02/03 a 08/03'), true);
t('digest deltas', [mail.text.includes('Seguidores: 55 (+3)'), mail.text.includes('Alcance em 7 dias: 500 (=)')], [true, true]);
t('unknown is n/d without a delta', mail.text.includes('Visitas ao perfil em 7 dias: n/d\n'), true);
t('no em dash in what Jorge reads', /—/.test(mail.text + mail.subject), false);

/* the run */
const values = { reach: 500, profile_views: 70, website_clicks: 2 };
const graph = async (method, path, params) => {
  if (path === '/me') return { username: 'x', followers_count: 55, media_count: 102 };
  if (path.endsWith('/media')) return media(method, path, params);
  if (params.metric === 'follows_and_unfollows') return { data: [{ name: params.metric, total_value: { breakdowns: [{ results: [{ dimension_values: ['FOLLOWER'], value: 6 }] }] } }] };
  return { data: [{ name: params.metric, total_value: { value: values[params.metric] } }] };
};
function world(over = {}) {
  const w = { history: legacy, rows: [], sent: [] };
  w.deps = (now) => ({
    now: new Date(now), graph, creds, subscribers: async () => 10, dbId: 'db', history: w.history, dryRun: false, log: () => {},
    save: (h) => { w.history = h; },
    notion: {
      queryDatabase: async () => w.rows,
      createPage: async (db, p) => { w.rows = [...w.rows, { id: `row${w.rows.length}`, p }]; },
      updatePage: async (id, p) => { w.rows = w.rows.map((r) => (r.id === id ? { id, p } : r)); },
    },
    sendEmail: async (m) => { w.sent.push(m); },
    ...over,
  });
  return w;
}
const MONDAY = '2026-03-09T11:07:00Z', WEDNESDAY = '2026-03-11T15:00:00Z';

const ok = world();
const first = await runWeekly(ok.deps(MONDAY));
t('normal week: one row, one email, no problems', [ok.rows.length, ok.sent.length, first.problems], [1, 1, []]);
t('normal week: numbers', [first.entry.profileVisits7d, first.entry.published, first.entry.removed, first.entry.follows7d, first.entry.unfollows7d], [70, 3, 1, 6, 0]);
await runWeekly(ok.deps(WEDNESDAY));
t('second run that week: same row, no second email, no extra entry', [ok.rows.length, ok.sent.length, ok.history.length], [1, 1, 3]);

const mailDown = world({ sendEmail: async () => { throw new Error('Resend HTTP 500'); } });
const failed = await runWeekly(mailDown.deps(MONDAY));
t('email failure is a problem and is not marked as sent', [failed.problems, mailDown.history.at(-1).emailedAt], [['e-mail: Resend HTTP 500'], undefined]);
const later = { ...mailDown.deps(WEDNESDAY), sendEmail: async (m) => { mailDown.sent.push(m); } };
await runWeekly(later);
t('the next run sends the missing email', mailDown.sent.length, 1);

const gaps = world({ subscribers: async () => { throw new Error('Resend HTTP 429'); }, notion: { queryDatabase: async () => { throw new Error('Notion down'); } } });
const partial = await runWeekly(gaps.deps(MONDAY));
t('email still goes out when Notion and Resend contacts fail', [gaps.sent.length, partial.problems.length], [1, 2]);
t('the email says what is missing', gaps.sent[0].text.includes('newsletter: Resend HTTP 429'), true);

const dry = world();
await runWeekly({ ...dry.deps(MONDAY), dryRun: true });
t('dry run touches nothing', [dry.rows.length, dry.sent.length, dry.history.length], [0, 0, 2]);
await rejects('no profile means no report', () => runWeekly({ ...world().deps(MONDAY), graph: async () => { throw new Error('token expired'); } }), /token expired/);

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
