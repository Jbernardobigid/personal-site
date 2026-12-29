/* Tests for the date switch and for what counts as real in a post. */
import { LIVE_FROM, extrasLive } from './ig-extras.mjs';
import { COMPARED_ELEMENTS, REAL_ELEMENT_OPTIONS, hasRealElement, kitElements, photoElements } from './ig-real-elements.mjs';
import { sampleKit } from './ig-kit-fixture.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};

/* ── the switch ────────────────────────────────────────────── */

t('switch date', LIVE_FROM, '2027-01-05');
for (const [name, at] of [['first photo post', '2026-12-31T13:10:00Z'], ['first kits', '2027-01-03T21:00:00Z'], ['first review', '2027-01-04T11:25:00Z'], ['last minute of 4 January in São Paulo', '2027-01-05T02:59:00Z']]) {
  t(`off for the ${name}`, extrasLive(new Date(at), {}), false);
}
t('on from midnight in São Paulo', extrasLive(new Date('2027-01-05T03:00:00Z'), {}), true);
t('the setting wins over the date', [extrasLive(new Date('2026-12-31T12:00:00Z'), { IG_EXTRAS: 'on' }), extrasLive(new Date('2028-01-01T12:00:00Z'), { IG_EXTRAS: 'off' })], [true, false]);
let error; try { extrasLive(new Date(), { IG_EXTRAS: 'yes' }); } catch (e) { error = e.message; }
t('a typo in the setting is an error', /IG_EXTRAS/.test(error), true);

/* ── what the pipeline fills in ────────────────────────────── */

t('photo post', photoElements({ photoRendered: true, people: ['Major Taylor'], hook: 'Joke' }), ['Real photo or video', 'Named person or group', 'Humor']);
t('text only, nobody named', photoElements({ photoRendered: false }), []);
const planned = (over, people) => kitElements({ kit: sampleKit({ hookType: 'Scene', ...over }), people });
t('a kit is always real footage', planned({}), ['Real photo or video']);
t('what the writer says will be seen and heard', planned({ onCamera: { face: true, voice: true, place: true } }, ['Kittie Knox']),
  ['Face', 'Voice', 'Real photo or video', 'Named person or group', 'Named event or place']);
t('his voice is not heard under a trending song', planned({ onCamera: { face: false, voice: true, place: false }, sound: { kind: 'trending', why: 'x' } }), ['Real photo or video']);
t('humor: a joke in the opening, or a funny idea', [planned({ hookType: 'Joke' }).includes('Humor'), kitElements({ kit: sampleKit({ hookType: 'Number' }), category: 'humor' }).includes('Humor'), planned({ hookType: 'Number' }).includes('Humor')], [true, true, false]);
t('only options Notion has', [...photoElements({ photoRendered: true, people: ['x'], hook: 'Joke' }), ...planned({ onCamera: { face: true, voice: true, place: true } }, ['x'])].every((e) => REAL_ELEMENT_OPTIONS.includes(e)), true);
t('no commas: Notion refuses them in an option', REAL_ELEMENT_OPTIONS.some((o) => o.includes(',')), false);
t('"None" is never compared', COMPARED_ELEMENTS.includes('None'), false);

/* ── is there anything real in it ──────────────────────────── */

t('a ticked element', hasRealElement({ realElements: ['Named event or place'], assetSource: 'Text only' }), true);
t('a joke alone is not', hasRealElement({ realElements: ['Humor'], assetSource: 'Real photo' }), false);
t('"None" wins over the other labels', hasRealElement({ realElements: ['None'], assetSource: 'Real photo', people: ['x'] }), false);
t('blank: a real photo is enough', hasRealElement({ realElements: [], assetSource: 'Real photo' }), true);
t('blank: a named person is enough', hasRealElement({ assetSource: 'Text only', people: ['Major Taylor'] }), true);
t('blank and text only', hasRealElement({ assetSource: 'Text only' }), false);
t('blank and AI image', hasRealElement({ assetSource: 'AI image' }), false);
t('nothing known at all', hasRealElement({}), false);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
