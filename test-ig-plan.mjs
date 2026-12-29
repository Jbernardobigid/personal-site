/* Tests for ig-plan-build.mjs: which idea goes on which day of the four-week plan.
   Every idea, person and date here is invented. */
import {
  buildPlan, dayOf, ideaObjective, mixTargets, reelStyle,
} from './ig-plan-build.mjs';
import { mondayOf, shiftDay } from './ig-account-metrics.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const freeze = (v) => {
  if (v && typeof v === 'object') Object.values(v).forEach(freeze);
  return Object.freeze(v);
};

/* ── fixtures ── */
const many = (n, category, objective, extra = () => ({})) => Array.from({ length: n }, (_, i) => ({
  id: `${category}-${objective[0]}${i}`, category, objective, idea: `Ideia ${category} ${i}`, topic: `${category}-${objective}-${i}`, people: [], ...extra(i),
}));
const bank = freeze([
  ...many(30, 'humor', 'Discovery'), ...many(12, 'advocacy', 'Discovery'), ...many(10, 'community', 'Discovery'),
  ...many(20, 'history', 'Authority', (i) => ({ people: [`Pessoa Inventada ${i}`] })), ...many(20, 'identity', 'Authority'), ...many(10, 'gear', 'Authority'),
  ...many(8, 'identity', 'Conversion'), ...many(8, 'community', 'Conversion'),
]);
const byId = new Map(bank.map((i) => [i.id, i]));
const SUNDAY = new Date('2030-01-06T21:00:00-03:00');   // the first planned week starts on 2030-01-07
const emptyLedger = freeze({ usedIds: [], recentCategories: [], picks: [] });
const build = (over = {}) => buildPlan({ ideas: bank, used: emptyLedger, now: SUNDAY, ...over });
// The weeks being planned, without the one under way that the file also keeps.
const ahead = ({ plan, start }) => plan.weeks.filter((w) => w.start >= start);
const slotsOf = (plan) => plan.weeks.flatMap((w) => w.slots);
const count = (slots) => ['Discovery', 'Authority', 'Conversion'].map((o) => slots.filter((s) => s.objective === o).length);
const later = (days) => new Date(SUNDAY.getTime() + days * 86_400_000);

/* ── small rules ── */
t('mix of 20', mixTargets(20), { Discovery: 10, Authority: 6, Conversion: 4 });
t('any size adds up', [1, 5, 10, 15, 35].map((n) => Object.values(mixTargets(n)).reduce((a, b) => a + b)), [1, 5, 10, 15, 35]);
t('own objective wins', ideaObjective({ category: 'humor', objective: 'Authority' }), 'Authority');
t('objective from the category', ['humor', 'advocacy', 'history', 'gear', 'mind'].map((category) => ideaObjective({ category })),
  ['Discovery', 'Discovery', 'Authority', 'Authority', 'Authority']);
t('a typo in the objective is not an objective', ideaObjective({ category: 'humor', objective: 'discovery' }), 'Discovery');
t('unknown category stays unknown', ideaObjective({ category: 'receitas' }), null);
t('Reel styles that worked', [
  { category: 'advocacy', idea: 'Respeite', people: ['X Y'] }, { category: 'gear', idea: '5 coisas no bolso' }, { category: 'humor', idea: 'Sinais de que piorou' },
  { category: 'humor', idea: 'O vento contra' }, { category: 'history', idea: 'X Y venceu', people: ['X Y'] }, { category: 'gear', idea: 'Pneu e pressão' },
].map(reelStyle), ['respect', 'list', 'list', 'humor', 'people', null]);

/* ── a plan from nothing ── */
const { plan, changes } = build();
const slots = slotsOf(plan);
t('contract shape', [Object.keys(plan), Object.keys(plan.weeks[0]), slots[0].id, Object.keys(slots[0]), plan.version, plan.createdAt],
  [['version', 'createdAt', 'weeks'], ['start', 'slots'], '2030-01-07-static', ['id', 'day', 'kind', 'ideaId', 'objective'], 1, SUNDAY.toISOString()]);
t('four weeks from the next Monday', plan.weeks.map((w) => w.start), ['2030-01-07', '2030-01-14', '2030-01-21', '2030-01-28']);
t('five slots on fixed days', plan.weeks[1].slots.map((s) => [s.day, s.kind]),
  [['2030-01-14', 'static'], ['2030-01-15', 'reel'], ['2030-01-17', 'static'], ['2030-01-18', 'reel'], ['2030-01-20', 'reel']]);
t('mix 10/6/4', count(slots), [10, 6, 4]);
t('one Conversion a week', plan.weeks.map((w) => count(w.slots)[2]), [1, 1, 1, 1]);
const statics = slots.filter((s) => s.kind === 'static');
t('statics: 6 Authority, 2 Conversion', count(statics), [0, 6, 2]);
t('statics are history or representation', statics.every((s) => ['history', 'identity'].includes(byId.get(s.ideaId).category)), true);
const doubled = (list) => list.filter((s, i) => i && byId.get(s.ideaId).category === byId.get(list[i - 1].ideaId).category);
t('no category twice in a row', doubled(slots), []);
t('no idea twice', new Set(slots.map((s) => s.ideaId)).size, 20);
t('the slot carries the idea\'s own objective', slots.every((s) => s.objective === byId.get(s.ideaId).objective), true);
t('nothing to report', changes, []);
t('same inputs, same plan', build().plan, plan);
t('bank order does not matter', build({ ideas: [...bank].reverse() }).plan, plan);
t('another week, other ideas', slotsOf(build({ now: later(7) }).plan)[0].ideaId === slots[0].ideaId, false);
t('on a Monday the plan starts that day', build({ now: later(1) }).plan.weeks[0].start, '2030-01-07');
t('--from and --weeks', build({ from: '2030-02-05', weeks: 2 }).plan.weeks.map((w) => w.start), ['2030-02-11', '2030-02-18']);
t('starts away from the last used category', byId.get(slotsOf(build({ used: { usedIds: [], recentCategories: [byId.get(slots[0].ideaId).category] } }).plan)[0].ideaId).category
  === byId.get(slots[0].ideaId).category, false);

/* ── one week later ── */
const next = build({ previous: freeze(structuredClone(plan)), now: later(7) });
t('the weeks already seen do not change', next.plan.weeks.slice(0, 4), plan.weeks);
t('only the new week is filled', [ahead(next).length, ahead(next)[3].slots.length, next.changes], [4, 5, []]);
t('the mix still holds', count(ahead(next).flatMap((w) => w.slots)), [10, 6, 4]);
t('running it again changes nothing', build({ previous: next.plan, now: later(7) }).plan.weeks, next.plan.weeks);

// 26 weeks in a row, every planned idea really used on its day.
let ledger = { usedIds: [], recentCategories: [], picks: [] };
let current = null;
let moved = 0, empty = 0;
for (let week = 0; week < 26; week++) {
  const run = build({ previous: current, used: ledger, now: later(week * 7) });
  moved += run.changes.length;
  empty += 20 - ahead(run).flatMap((w) => w.slots).length;
  current = run.plan;
  const used = ahead(run)[0].slots.map((s) => ({ ...byId.get(s.ideaId), at: `${s.day}T13:05:00Z` }));
  ledger = {
    usedIds: [...ledger.usedIds, ...used.map((i) => i.id)], recentCategories: [used.at(-1).category],
    picks: [...ledger.picks, ...used.map(({ id, topic, people, at }) => ({ id, topic, people, at }))],
  };
}
const tooSoon = ledger.picks.filter((p, i) => ledger.picks.slice(0, i).some((q) => q.topic === p.topic && Date.parse(p.at) - Date.parse(q.at) < 90 * 86_400_000));
t('half a year: no repeat within 90 days, no empty day, no reshuffle', [ledger.picks.length, tooSoon.length, empty, moved], [130, 0, 0, 0]);

/* ── slots that no longer hold ── */
const [first, second] = plan.weeks[1].slots;
const usedMeanwhile = { usedIds: [first.ideaId], picks: [{ id: first.ideaId, topic: byId.get(first.ideaId).topic, at: '2030-01-10T12:00:00Z' }] };
const repaired = build({ previous: plan, used: usedMeanwhile });
t('an idea used meanwhile is replaced and reported', repaired.changes.map((c) => [c.day, c.from, c.to !== first.ideaId && byId.has(c.to), c.reason]),
  [[first.day, first.ideaId, true, 'já foi usada em 10/01']]);
t('every other slot stays', slotsOf(repaired.plan).filter((s, i) => s.ideaId !== slots[i].ideaId).map((s) => s.day), [first.day]);
const removed = build({ previous: plan, ideas: bank.filter((i) => i.id !== second.ideaId) });
t('an idea gone from the bank is replaced', removed.changes.map((c) => [c.from, c.reason]), [[second.ideaId, 'saiu do banco de ideias']]);
const card = (over) => ({ id: 'card', date: '2030-01-02', topic: null, people: [], title: '', caption: '', ...over });
const blockedByCard = build({ previous: plan, cards: [card({ topic: byId.get(second.ideaId).topic })] });
t('a published card with the same topic blocks it', blockedByCard.changes.map((c) => c.from), [second.ideaId]);
const person = statics.map((s) => byId.get(s.ideaId)).find((i) => i.people.length);
t('so does a person named only in an old caption', build({ previous: plan, cards: [card({ caption: `Hoje falo de ${person.people[0].toUpperCase()}.` })] }).changes.map((c) => c.from), [person.id]);
t('a card from long ago does not', build({ previous: plan, cards: [card({ date: '2029-09-01', topic: byId.get(second.ideaId).topic })] }).changes, []);
t('undated use in the old ledger does not', build({ previous: plan, used: { usedIds: slots.map((s) => s.ideaId) } }).changes, []);
const relabelled = bank.map((i) => (i.id === statics[0].ideaId ? { ...i, objective: 'Discovery' } : i));
t('a photo whose goal became Discovery is replaced', build({ previous: plan, ideas: relabelled }).changes.map((c) => c.from), [statics[0].ideaId]);
const sameTopic = bank.map((i) => (i.id === slots[7].ideaId ? { ...i, topic: byId.get(slots[2].ideaId).topic } : i));
t('two planned slots with one topic: the later one moves', build({ previous: plan, ideas: sameTopic }).changes.map((c) => c.day), [slots[7].day]);

/* ── the week under way ── */
const wednesday = new Date('2030-01-09T12:00:00-03:00');
const midweek = build({ previous: plan, now: wednesday });
t('the current week stays as it is', [midweek.plan.weeks[0], midweek.plan.weeks.length], [plan.weeks[0], 5]);
t('its remaining topics are not planned again', slotsOf(midweek.plan).length, new Set(slotsOf(midweek.plan).map((s) => s.ideaId)).size);
t('past weeks are dropped', build({ previous: plan, now: later(22) }).plan.weeks[0].start, '2030-01-28');

/* ── a bank that cannot fill the mix ── */
const oneConversion = bank.filter((i) => i.objective !== 'Conversion' || i.id === 'identity-C0');
const short = slotsOf(build({ ideas: oneConversion }).plan);
t('short of Conversion: every day filled, goals honest', [short.length, count(short)[2], short.every((s) => s.objective === byId.get(s.ideaId).objective)], [20, 1, true]);
t('and still no Discovery on a photo day', short.some((s) => s.kind === 'static' && s.objective === 'Discovery'), false);
const burst = build({ ideas: bank, previous: build({ ideas: bank.filter((i) => i.objective !== 'Conversion') }).plan, now: later(7) });
t('new Conversion ideas do not crowd one week', count(ahead(burst)[3].slots)[2], 2);
const tiny = build({ ideas: [bank[0], bank.find((i) => i.category === 'history')] });
t('no ideas left: the day is left out, never invented', slotsOf(tiny.plan).map((s) => s.kind), ['static', 'reel']);
t('gear only when history and representation are gone', slotsOf(build({ ideas: bank.filter((i) => !['history', 'identity'].includes(i.category)) }).plan)
  .filter((s) => s.kind === 'static').every((s) => byId.get(s.ideaId).category === 'gear'), true);
t('ideas without labels work', count(slotsOf(build({ ideas: bank.map(({ id, category, idea }) => ({ id, category, idea })) }).plan)), [12, 8, 0]);

/* ── what worked goes first ── */
const mixed = [...bank.filter((i) => i.objective !== 'Discovery'), ...many(20, 'gear', 'Discovery'), ...many(20, 'mind', 'Discovery'), ...many(12, 'humor', 'Discovery'), ...many(12, 'advocacy', 'Discovery')];
const reels = slotsOf(build({ ideas: mixed }).plan).filter((s) => s.objective === 'Discovery').map((s) => mixed.find((i) => i.id === s.ideaId).category);
t('Reels take humor and respect before the rest', [reels.filter((c) => c === 'humor').length, reels.filter((c) => c === 'advocacy').length], [5, 5]);
t('Portuguese day', [dayOf('2030-01-07'), dayOf('2030-01-13')], ['seg 07/01', 'dom 13/01']);
t('helpers agree on Mondays', plan.weeks.every((w) => mondayOf(w.start) === w.start && w.slots.every((s) => s.day <= shiftDay(w.start, 6))), true);

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
