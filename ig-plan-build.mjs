/**
 * ig-plan-build.mjs
 * Chooses the ideas for the coming weeks of Instagram: three Reels and two photo posts a
 * week. Pure functions, no network and no Claude: the same bank, ledger, cards and
 * previous plan always give the same new plan.
 *
 * What a slot takes, strongest rule first:
 *   1. No idea, topic or person used within 90 days (topic-rotation.mjs), counting the
 *      ledger, the published cards and the plan itself. If nothing qualifies, the day is
 *      left out of the plan and ig-plan-page.mjs reports it.
 *   2. Photo posts never take Discovery. They are for history, representation and race
 *      stories; other subjects that suit a photo only fill in when those run out.
 *   3. No category twice in a row.
 *   4. The mix over the window, 50% Discovery, 30% Authority, 20% Conversion, spread
 *      evenly. A slot always shows the goal its idea really has, never the one it was
 *      meant to have, so a shortage in the bank stays visible.
 *   5. Reels prefer humor, lists, respect for cyclists on the road, and real people and
 *      places, taking turns.
 * Within what is left: never-used ideas, then the style used least, then a draw seeded
 * with the week.
 */

import crypto from 'crypto';
import { PLAN_VERSION, plannedSlot } from './ig-plan-file.mjs';
import { mondayOf, saoPauloDay, shiftDay } from './ig-account-metrics.mjs';
import { suitsPhoto } from './pick-photo-topic.mjs';
import { ROTATION_DAYS, rotationPool, slugKey } from './topic-rotation.mjs';

const DAY_MS = 86_400_000;

// Days after Monday. Photo days follow the photo-day workflow (Monday and Thursday).
const PHOTO_DAYS = [0, 3];
const REEL_DAYS = [1, 4, 6];
const WEEK = [...PHOTO_DAYS.map((offset) => ({ offset, kind: 'static' })), ...REEL_DAYS.map((offset) => ({ offset, kind: 'reel' }))]
  .sort((a, b) => a.offset - b.offset);

/** The days one week should have, whether or not the plan could fill them. */
export const weekDays = (start) => WEEK.map(({ offset, kind }) => ({ start, day: shiftDay(start, offset), kind }));

const MIX = { Discovery: 0.5, Authority: 0.3, Conversion: 0.2 };
// Which goals each kind may take, in order of preference.
const GOALS = { static: ['Authority', 'Conversion'], reel: ['Discovery', 'Conversion', 'Authority'] };
// A shortage must not be made up with a week full of asks.
const MAX_CONVERSION_PER_WEEK = 2;

/* ── what an idea is for ───────────────────────────────────── */

// For ideas without an objective of their own. No category stands for Conversion: that
// depends on what the post asks for, so only an explicit label counts.
const OBJECTIVE_BY_CATEGORY = {
  humor: 'Discovery',       // sent to friends who ride
  advocacy: 'Discovery',    // respect on the road reaches people who don't ride
  history: 'Authority',
  identity: 'Authority',
  tips: 'Authority',
  gear: 'Authority',
  mind: 'Authority',
  community: 'Authority',
  strava: 'Authority',
};

/** The idea's own objective, else its category's, else null (never planned). */
export function ideaObjective(idea) {
  if (Object.hasOwn(MIX, idea.objective ?? '')) return idea.objective;
  return OBJECTIVE_BY_CATEGORY[idea.category] ?? null;
}

const LIST = /^(?:(?:as|os)\s+)?(?:\d+\s|(?:sinais|coisas|tipos|níveis|estágios|fases|erros|regras|palavras|motivos|frases|desculpas)\s)/i;

/** Which of the preferred Reel types this idea is, or null. */
export function reelStyle(idea) {
  if (idea.category === 'advocacy') return 'respect';
  if (LIST.test(idea.idea ?? '')) return 'list';
  if (idea.category === 'humor') return 'humor';
  return idea.people?.length > 0 || idea.category === 'community' ? 'people' : null;
}

const PHOTO_SUBJECTS = ['history', 'identity'];   // race stories live in identity
const photoStyle = (idea) => (PHOTO_SUBJECTS.includes(idea.category) ? idea.category : null);
const STYLE = { static: photoStyle, reel: reelStyle };

const allowed = (kind, idea) => GOALS[kind].includes(ideaObjective(idea)) && (kind !== 'static' || suitsPhoto(idea));

/* ── the mix ───────────────────────────────────────────────── */

const GOAL_NAMES = Object.keys(MIX);
const tally = (count) => Object.fromEntries(GOAL_NAMES.map((o) => [o, count(o)]));

/** How many of `total` slots each goal should get. Always adds up to `total`. */
export function mixTargets(total) {
  const whole = tally((o) => Math.floor(total * MIX[o]));
  const left = total - GOAL_NAMES.reduce((sum, o) => sum + whole[o], 0);
  const fraction = (o) => total * MIX[o] - whole[o];
  const rounded = [...GOAL_NAMES].sort((a, b) => fraction(b) - fraction(a)).slice(0, left);
  return tally((o) => whole[o] + (rounded.includes(o) ? 1 : 0));
}

/** Splits the goals still missing between the open photo and Reel slots. */
function quotas(missing, open) {
  const take = (goals, room, left) => goals.reduce((acc, o) => {
    const n = Math.max(0, Math.min(left[o], acc.room));
    return { room: acc.room - n, quota: { ...acc.quota, [o]: n } };
  }, { room, quota: {} }).quota;
  const photo = take(GOALS.static, open.static, missing);
  const reel = take(GOALS.reel, open.reel, tally((o) => missing[o] - (photo[o] ?? 0)));
  return { static: photo, reel };
}

/* ── what counts as used ───────────────────────────────────── */

const startOfDay = (day) => new Date(`${day}T00:00:00-03:00`);
const asPick = (idea, day) => ({ id: idea.id, topic: idea.topic ?? null, people: idea.people ?? [], at: startOfDay(day).toISOString() });

/** Cards without People still name them: look for the bank's people in their text. */
function cardPick(card, knownPeople) {
  const text = `-${slugKey(`${card.title ?? ''} ${card.caption ?? ''}`)}-`;
  const people = card.people?.length ? card.people : knownPeople.filter((p) => text.includes(`-${slugKey(p)}-`));
  return { id: `card:${card.id}`, topic: card.topic ?? null, people, at: card.date };
}

export const shortDate = (day) => day.split('-').slice(1).reverse().join('/');
const WEEKDAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
/** "Seg 07/01" */
export const dayOf = (day) => `${WEEKDAYS[startOfDay(day).getUTCDay()]} ${shortDate(day)}`;

/** Why a slot already in the plan can't stay, in Portuguese, or null. */
function whyNot(idea, { day, kind }, used) {
  if (!idea) return 'saiu do banco de ideias';
  if (!allowed(kind, idea)) return kind === 'static' ? 'não serve mais para um post de foto' : 'ficou sem objetivo';
  const at = startOfDay(day);
  if (rotationPool([idea], used, at).status !== 'forced') return null;
  const own = used.picks.filter((p) => p.id === idea.id && Date.parse(p.at) > at.getTime() - ROTATION_DAYS * DAY_MS).at(-1);
  if (own) return `já foi usada em ${shortDate(saoPauloDay(new Date(own.at)))}`;
  return `o assunto ou a pessoa já aparece em menos de ${ROTATION_DAYS} dias`;
}

/* ── choosing ──────────────────────────────────────────────── */

const draw = (start, idea) => crypto.createHash('sha256').update(`${start}|${idea.id}`).digest('hex');

function best(ideas, cell, styleUse) {
  const rated = ideas.map((idea) => ({ idea, uses: styleUse(STYLE[cell.kind](idea)), order: draw(cell.start, idea) }));
  return rated.reduce((a, b) => (b.uses < a.uses || (b.uses === a.uses && b.order < a.order) ? b : a)).idea;
}

/** The idea for one open slot, or null when nothing obeys the 90-day rule. */
function choose(cell, goals, { ideas, used, neighbours, styleUse }) {
  const style = STYLE[cell.kind];
  const attempts = [true, false].flatMap((spread) => goals.flatMap((goal) => [true, false].map((proven) => ({ spread, goal, proven }))));
  for (const { spread, goal, proven } of attempts) {
    const pool = ideas.filter((i) => allowed(cell.kind, i) && ideaObjective(i) === goal
      && !(spread && neighbours.includes(i.category)) && !(proven && !style(i)));
    const { eligible, status } = rotationPool(pool, used, startOfDay(cell.day));
    if (status !== 'forced') return best(eligible, cell, styleUse);
  }
  return null;
}

/** Splits the previous plan into slots that stay and slots that must be replaced. */
function review(grid, previous, bank, used) {
  return grid.reduce((acc, cell) => {
    const old = plannedSlot(previous, cell.day, cell.kind);
    if (!old) return acc;
    const idea = bank.get(old.ideaId);
    const reason = whyNot(idea, cell, { ...used, picks: acc.picks });
    if (reason) return { ...acc, broken: [...acc.broken, { day: cell.day, kind: cell.kind, from: old.ideaId, reason }] };
    return { ...acc, kept: new Map(acc.kept).set(cell.day, idea), picks: [...acc.picks, asPick(idea, cell.day)] };
  }, { kept: new Map(), broken: [], picks: used.picks });
}

/** Fills the open slots in day order. Returns a map of day -> idea. */
function fill(grid, { kept, picks }, { ideas, used, lastCategory }) {
  const targets = mixTargets(grid.length);
  const goalsIn = (cells, chosen) => tally((o) => cells.filter((c) => chosen.has(c.day) && ideaObjective(chosen.get(c.day)) === o).length);
  const keptGoals = goalsIn(grid, kept);
  const open = (kind) => grid.filter((c) => c.kind === kind && !kept.has(c.day)).length;
  const quota = quotas(tally((o) => targets[o] - keptGoals[o]), { static: open('static'), reel: open('reel') });

  return grid.reduce((state, cell, k) => {
    const { chosen } = state;
    if (chosen.has(cell.day)) return state;
    const sofar = goalsIn(grid.slice(0, k), chosen);
    const thisWeek = goalsIn(grid.filter((c) => c.start === cell.start), chosen);
    const behind = (o) => MIX[o] * (k + 1) - sofar[o];
    const goals = GOALS[cell.kind]
      .filter((o) => o !== 'Conversion' || thisWeek.Conversion < MAX_CONVERSION_PER_WEEK)
      .sort((a, b) => (state.quota[cell.kind][b] > 0) - (state.quota[cell.kind][a] > 0) || behind(b) - behind(a));
    const before = grid.slice(0, k).findLast((c) => chosen.has(c.day));
    const idea = choose(cell, goals, {
      ideas,
      used: { ...used, picks: state.picks },
      neighbours: [before ? chosen.get(before.day).category : lastCategory, chosen.get(grid[k + 1]?.day)?.category],
      styleUse: (name) => grid.filter((c) => c.kind === cell.kind && chosen.has(c.day) && STYLE[c.kind](chosen.get(c.day)) === name).length,
    });
    if (!idea) return state;
    const goal = ideaObjective(idea);
    const left = { ...state.quota[cell.kind], [goal]: Math.max(0, state.quota[cell.kind][goal] - 1) };
    return {
      chosen: new Map(chosen).set(cell.day, idea),
      picks: [...state.picks, asPick(idea, cell.day)],
      quota: { ...state.quota, [cell.kind]: left },
    };
  }, { chosen: kept, picks, quota }).chosen;
}

/* ── the plan ──────────────────────────────────────────────── */

/**
 * The plan for `weeks` weeks from the first Monday on or after `from` (by default
 * tomorrow, because today's post may already have gone out). Slots of the previous plan
 * stay unless they broke a rule. The week under way is never touched.
 * @param {{ ideas: object[], used: object, cards?: object[], previous?: object|null,
 *   now?: Date, from?: string, weeks?: number }} input  cards as cardFromNotion returns them
 * @returns {{ plan: object, start: string, changes: { day: string, kind: string, from: string, to: string|null, reason: string }[] }}
 */
export function buildPlan({ ideas, used, cards = [], previous = null, now = new Date(), from = shiftDay(saoPauloDay(now), 1), weeks = 4 }) {
  const start = mondayOf(shiftDay(from, 6));
  const oldWeeks = previous?.weeks ?? [];
  const starts = [...new Set([
    ...Array.from({ length: weeks }, (_, i) => shiftDay(start, i * 7)),
    ...oldWeeks.map((w) => w.start).filter((s) => s > start),
  ])].sort();
  const today = saoPauloDay(now);
  const running = oldWeeks.filter((w) => !starts.includes(w.start) && shiftDay(w.start, 6) >= today);
  const grid = starts.flatMap(weekDays);

  const bank = new Map(ideas.map((i) => [i.id, i]));
  const knownPeople = [...new Set(ideas.flatMap((i) => i.people ?? []))];
  const ahead = running.flatMap((w) => w.slots).filter((s) => bank.has(s.ideaId));
  const ledger = {
    ...used,
    picks: [
      ...(used.picks ?? []),
      ...cards.map((c) => cardPick(c, knownPeople)),
      ...ahead.filter((s) => s.day >= today).map((s) => asPick(bank.get(s.ideaId), s.day)),
    ],
  };
  const lastCategory = bank.get(ahead.at(-1)?.ideaId)?.category ?? used.recentCategories?.at(-1) ?? null;

  const { kept, broken, picks } = review(grid, previous, bank, ledger);
  const chosen = fill(grid, { kept, picks }, { ideas, used: ledger, lastCategory });
  const slot = ({ day, kind }) => ({ id: `${day}-${kind}`, day, kind, ideaId: chosen.get(day).id, objective: ideaObjective(chosen.get(day)) });
  const planned = starts.map((s) => ({ start: s, slots: grid.filter((c) => c.start === s && chosen.has(c.day)).map(slot) }));
  return {
    plan: { version: PLAN_VERSION, createdAt: now.toISOString(), weeks: [...running, ...planned] },
    start,
    changes: broken.map(({ day, kind, from: old, reason }) => ({ day, kind, from: old, to: chosen.get(day)?.id ?? null, reason })),
  };
}
