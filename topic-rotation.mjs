/**
 * topic-rotation.mjs
 * Shared rotation rule for the cycling idea bank (cycling-topics.mjs for Reels,
 * pick-photo-topic.mjs for photo days — both append to the same usedIds ledger).
 *
 * Unused ideas always come first. Once a pool is exhausted, the old "cycled"
 * fallback reopened the WHOLE pool with no memory, so a random pick could
 * return an idea used days earlier: history-02 went out on 2026-09-12, 09-21
 * and 09-28, because the per-category spread gives the small history category
 * (6 ideas) a quarter of all photo-day draws. Now only the stalest half of the
 * pool is eligible, so an idea waits for at least half the pool to go by
 * before it can return.
 */

// Position of each idea's most recent use in the ledger (-1 = never used).
function lastUseIndex(usedIds) {
  const last = new Map();
  usedIds.forEach((id, i) => last.set(id, i));
  return last;
}

export function stalestIdeas(pool, usedIds) {
  const last = lastUseIndex(usedIds);
  const fresh = pool.filter(i => !last.has(i.id));
  if (fresh.length > 0) return { eligible: fresh, cycled: false };
  const byAge = [...pool].sort((a, b) => last.get(a.id) - last.get(b.id));
  return { eligible: byAge.slice(0, Math.ceil(pool.length / 2)), cycled: true };
}

/* ── 90-day rule and ledger writes ─────────────────────────────
 * cycling-topics-used.json had no dates. Picks made from now on are also
 * recorded in `picks` as { id, topic, people, at }. Ids that only exist in the
 * old usedIds list have an unknown date, so they cannot be blocked by date:
 * they rank after never-used ideas and follow the stalest-half rule above.
 * Every function here returns a new object and keeps fields it does not know.
 */

export const ROTATION_DAYS = 90;
const DAY_MS = 86_400_000;

/** Comparable form of a name or topic: no accents, no case, hyphenated. */
export function slugKey(text) {
  return String(text ?? '')
    .normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** What an idea, pick or card is about: its topic and every person in it. */
export function subjectKeys({ topic, people } = {}) {
  return [topic, ...(people ?? [])].map(slugKey).filter(Boolean);
}

// Time of the latest dated pick sharing this idea's id, topic or person.
function lastDatedUse(idea, picks) {
  const keys = new Set(subjectKeys(idea));
  return picks
    .filter(p => p.id === idea.id || subjectKeys(p).some(k => keys.has(k)))
    .map(p => Date.parse(p.at))
    .filter(Number.isFinite)
    .reduce((latest, at) => Math.max(latest, at), -Infinity);
}

/**
 * Narrows a pool to what may be picked now. status:
 *   'fresh'  never used, and nothing about it used within 90 days
 *   'rested' used before, but not within 90 days (stalest half)
 *   'forced' nothing qualifies, so the least recently used one(s)
 */
export function rotationPool(pool, used, now = new Date()) {
  const picks = used.picks ?? [];
  const usedIds = used.usedIds ?? [];
  const cutoff = now.getTime() - ROTATION_DAYS * DAY_MS;
  const rated = pool.map(idea => ({ idea, at: lastDatedUse(idea, picks) }));
  const free = rated.filter(r => r.at <= cutoff).map(r => r.idea);

  if (free.length === 0) {
    const oldest = Math.min(...rated.map(r => r.at));
    return { eligible: rated.filter(r => r.at === oldest).map(r => r.idea), status: 'forced' };
  }
  const seen = new Set([...usedIds, ...picks.map(p => p.id)]);
  const fresh = free.filter(i => !seen.has(i.id));
  if (fresh.length > 0) return { eligible: fresh, status: 'fresh' };
  return { eligible: stalestIdeas(free, usedIds).eligible, status: 'rested' };
}

/** New ledger with this pick dated. */
export function recordPick(used, idea, now = new Date()) {
  const pick = { id: idea.id, topic: idea.topic ?? null, people: [...(idea.people ?? [])], at: now.toISOString() };
  return { ...used, picks: [...(used.picks ?? []), pick] };
}

/** Undoes the latest pick. Returns null when bankId is not the latest one. */
export function removeLastPick(used, bankId) {
  if (used.usedIds?.at(-1) !== bankId) return null;
  const next = { ...used };
  for (const field of ['usedIds', 'recentTitles', 'recentCategories', 'recentShapes']) {
    if (Array.isArray(used[field])) next[field] = used[field].slice(0, -1);
  }
  if (used.picks?.at(-1)?.id === bankId) next.picks = used.picks.slice(0, -1);
  return next;
}

/* ── labels carried from the idea to the card ──────────────── */

const BLACK_IDENTITY_CATEGORIES = ['identity', 'history', 'advocacy'];

// Notion pillar option -> pillar id in generate-carousel.mjs's PILLAR_HASHTAGS.
const PILLAR_IDS = {
  'Cycling': 'cycling',
  'Black Identity': 'black-identity',
  'Technology': 'technology',
  'Entrepreneurship': 'entrepreneurship',
  'Fatherhood': 'fatherhood',
  'Learning': 'learning',
  'Career After 40': 'career-growth',
};

export function ideaPillar(idea) {
  if (idea.pillar) return idea.pillar;
  return BLACK_IDENTITY_CATEGORIES.includes(idea.category) ? 'Black Identity' : 'Cycling';
}

export function pillarId(pillar) {
  return PILLAR_IDS[pillar] ?? 'cycling';
}

/** The IG_IDEA_LABELS payload: pillar always, the rest only when the idea has it. */
export function ideaLabels(idea) {
  const optional = ['objective', 'topic', 'people', 'sources']
    .filter(k => idea[k]?.length > 0)
    .map(k => [k, idea[k]]);
  return { pillar: ideaPillar(idea), ...Object.fromEntries(optional) };
}

