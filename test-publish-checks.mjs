/* Tests for the bridge between the content rules and the publisher. */
import { bankVocabulary, checksMode, createChecks, recentFilter } from './publish-checks.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const now = () => new Date('2030-04-01T12:00:00Z');
const text = (s) => ({ type: 'rich_text', rich_text: s ? [{ plain_text: s }] : [] });
const select = (name) => ({ type: 'select', select: name ? { name } : null });
const page = (id, { caption = 'Pedal de domingo.', topic = '', labels = true, date = null, asset = 'Real photo' } = {}) => ({
  id, created_time: '2030-03-30T12:00:00Z',
  properties: {
    Name: { type: 'title', title: [{ plain_text: id }] }, Caption: text(caption), Topic: text(topic),
    Pillar: select(labels && 'Cycling'), Series: select(labels && 'Cycling'), Objective: select(labels && 'Discovery'), Origin: select(labels && 'Pipeline'), 'Asset Source': select(asset),
    People: { type: 'multi_select', multi_select: [] }, 'Whats New': text(''), Sources: text(''), 'Publish Date': { type: 'date', date: date && { start: date } },
  },
});
const vocabulary = { knownPeople: [], knownTopics: [] };
const setup = (recent, mode) => {
  const lines = [];
  return { lines, check: createChecks({ queryCards: async () => recent, mode, now, vocabulary, log: (l) => lines.push(l) }) };
};
const card = (p, caption = 'Pedal de domingo.') => ({ page: p, caption, name: p.id });

const clean = setup([], 'block');
t('a complete card passes', [await clean.check(card(page('a'))), clean.lines], [{ ok: true }, []]);

const bare = setup([], 'block');
const refused = await bare.check(card(page('a', { labels: false })));
t('missing labels are refused, each with a reason', [refused.ok, refused.reasons.length], [false, 4]);
const soft = setup([], 'warn');
t('warn mode lets it through but says so', [(await soft.check(card(page('a', { labels: false })))).ok, soft.lines.length], [true, 4]);

const textOnly = card(page('a', { asset: 'Text only' }));
const unreal = await setup([], 'block').check(textOnly);
t('a pipeline post with nothing real in it is refused, with the reason', [unreal.ok, unreal.reasons.length, /Real Elements/.test(unreal.reasons[0])], [false, 1, true]);
const early = createChecks({ queryCards: async () => [], now: () => new Date('2027-01-04T15:00:00Z'), vocabulary, log: () => {} });
t('but not before the switch', await early(textOnly), { ok: true });

const repeat = setup([page('old', { topic: 'bike-fit', date: '2030-03-01', caption: 'Outra.' })], 'block');
t('same topic within 90 days', (await repeat.check(card(page('a', { topic: 'bike-fit' })))).reasons[0].includes('bike-fit'), true);
const sent = setup([], 'block');
t('the caption that goes out is the one checked', (await sent.check(card(page('a'), 'Texto com [inserir link] sobrando'))).ok, false);

t('90 days back', recentFilter(now()).and[1].date.on_or_after, '2030-01-01');
t('mode from the environment', [checksMode({}), checksMode({ IG_CHECKS: 'warn' })], ['block', 'warn']);
let error; try { checksMode({ IG_CHECKS: 'blok' }); } catch (e) { error = e.message; }
t('a typo in the setting is an error, not silence', /IG_CHECKS/.test(error), true);
t('the real idea bank loads', Array.isArray(bankVocabulary().knownPeople), true);

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
