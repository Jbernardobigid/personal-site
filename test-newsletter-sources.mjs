/* Tests for newsletter signups by source. Contacts are invented, in the shape Resend returns. */
import { STORIES_LINK, placementOf, signupStats } from './newsletter-sources.mjs';
import { describeSource } from './api/_signup-source.js';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};

/* ── placement ─────────────────────────────────────────────── */

for (const [source, want] of [
  ['instagram/bio/a-intersecao', 'bio'], ['instagram/stories/a-intersecao', 'stories'], ['instagram/story', 'stories'],
  ['instagram/dm', 'other'], ['google/cpc', 'other'], ['linkedin', 'other'],
  ['/', 'unknown'], ['/blog/posts/x.html', 'unknown'], ['unknown', 'unknown'], [null, 'unknown'], ['', 'unknown'],
]) t(`${source} is ${want}`, placementOf(source), want);

// The link handed to him has to come back as Stories after the signup form has cleaned it.
const query = new URL(STORIES_LINK).searchParams;
const utm = { source: query.get('utm_source'), medium: query.get('utm_medium'), campaign: query.get('utm_campaign') };
t('the Stories link is counted as Stories', placementOf(describeSource({ path: '/', utm })), 'stories');

/* ── the week ──────────────────────────────────────────────── */

const week = { first: '2027-03-08', last: '2027-03-14' };
const contact = (created, { confirmed, source, active = true } = {}) => ({
  id: Math.random().toString(36), created_at: `${created} 13:43:50.458026+00`, unsubscribed: !active,
  properties: { ...(confirmed ? { confirmed_at: { value: confirmed, type: 'string' } } : {}), ...(source ? { signup_source: { value: source, type: 'string' } } : {}) },
});
const list = [
  contact('2027-03-08', { confirmed: '2027-03-08', source: 'instagram/bio/a-intersecao' }),
  contact('2027-03-07', { confirmed: '2027-03-14', source: 'instagram/stories/a-intersecao' }),   // asked before, confirmed in the week
  contact('2027-03-10', { confirmed: '2027-03-10', source: 'google/cpc' }),
  contact('2027-03-11', { confirmed: '2027-03-11', source: '/' }),
  contact('2027-03-12', { confirmed: '2027-03-12' }),                                              // its labels were lost
  contact('2027-03-12', { confirmed: '2027-03-13', source: 'instagram/bio', active: false }),      // confirmed, then left
  contact('2027-03-13', { active: false, source: 'instagram/bio' }),                               // never clicked
  contact('2027-03-01', { active: false }),                                                        // never clicked, other week
  contact('2027-03-01', { confirmed: '2027-03-02', source: 'instagram/bio' }),                     // other week
  contact('2026-10-01'), contact('2026-10-02'), contact('2026-10-03', { active: false }),          // from before confirmation
  contact('2026-10-04', { confirmed: '2027-03-09' }),
];
const stats = signupStats(list, week);
t('only people who confirmed in the week', stats.confirmed, 6);
t('by placement, unknown apart', stats.byPlacement, { bio: 2, stories: 1, other: 1, unknown: 2 });
t('the parts add up', Object.values(stats.byPlacement).reduce((a, b) => a + b), stats.confirmed);
t('other links are named', stats.otherTags, { 'google/cpc': 1 });
t('asked in the week and did not confirm', stats.waiting, 1);
t('the older list is apart', [stats.olderActive, stats.olderConfirmed], [2, 1]);
t('nobody', signupStats([], week), { confirmed: 0, byPlacement: { bio: 0, stories: 0, other: 0, unknown: 0 }, otherTags: {}, waiting: 0, olderConfirmed: 0, olderActive: 0 });
// 23:30 on the 28th in São Paulo is already the 29th in UTC: that person never got a confirmation email.
t('days are São Paulo days', signupStats([{ ...contact('2026-12-29'), created_at: '2026-12-29 02:30:00+00' }], week).olderActive, 1);
let error; try { signupStats([{ created_at: 'soon' }], week); } catch (e) { error = e.message; }
t('an unreadable date is an error, not a guess', /data de criação/.test(error), true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
