/**
 * ig-real-elements.mjs
 * What is real in a post: the "Real Elements" field on its Notion card. It exists to learn
 * why Jorge's own posts do better, and to stop the pipeline from publishing one with
 * nothing real in it.
 *
 * One rule for reading it: a blank field means nobody said, never "no". Once something is
 * ticked, what is not ticked is a no.
 */

export const REAL_ELEMENTS_FIELD = 'Real Elements';
const FOOTAGE = 'Real photo or video';
const PERSON = 'Named person or group';
const PLACE = 'Named event or place';
const HUMOR = 'Humor';
const REAL = ['Face', 'Voice', FOOTAGE, PERSON, PLACE];

/** The options in Notion. "None" is how a person says there is nothing real. */
export const REAL_ELEMENT_OPTIONS = [...REAL, HUMOR, 'None'];
/** The ones the weekly review compares. */
export const COMPARED_ELEMENTS = [...REAL, HUMOR];

const REAL_ASSETS = ['Real photo', 'Real video', 'Community footage'];
const pick = (pairs) => pairs.filter(([, present]) => present).map(([name]) => name);

/** What a rendered photo post is known to have. Whether a face shows is not known here. */
export const photoElements = ({ photoRendered, people = [], hook = null }) => pick([
  [FOOTAGE, photoRendered], [PERSON, people.length > 0], [HUMOR, hook === 'Joke'],
]);

/**
 * What a Reel kit plans to show. He may film it differently, so the field stays editable.
 * A funny Reel can open with a number, so the category of its idea counts too.
 */
export function kitElements({ kit, people = [], category = null }) {
  const { face = false, voice = false, place = false } = kit.onCamera ?? {};
  return pick([
    ['Face', face], ['Voice', voice && kit.sound.kind === 'original'], [FOOTAGE, true],
    [PERSON, people.length > 0], [PLACE, place], [HUMOR, category === 'humor' || kit.hookType === 'Joke'],
  ]);
}

/**
 * Whether a card says there is something real in it. A blank field falls back to its other
 * labels, because cards made before the field existed only have those.
 */
export function hasRealElement({ realElements = [], assetSource = null, people = [] }) {
  if (realElements.length) return realElements.some((name) => REAL.includes(name));
  return REAL_ASSETS.includes(assetSource) || people.length > 0;
}
