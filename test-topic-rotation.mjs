/* Unit tests for topic-rotation.mjs (stalestIdeas), the shared idea-bank rule
   behind cycling-topics.mjs and pick-photo-topic.mjs, plus the 90-day rule and
   the photo-day scripts run end to end in a temp folder with fake builders. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import {
  stalestIdeas, rotationPool, recordPick, removeLastPick, ideaPillar, pillarId, ideaLabels,
} from './topic-rotation.mjs';
import { pickIdea } from './pick-photo-topic.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const ids = (r) => r.eligible.map(i => i.id).sort();
const pool = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => ({ id }));

t('unused ideas come first', ids(stalestIdeas(pool, ['a', 'b', 'c', 'd'])), ['e', 'f']);
t('not cycled while unused remain', stalestIdeas(pool, ['a']).cycled, false);

// All used; last uses in order b, c, f, a, e, d → stalest half is b, c, f.
const r = stalestIdeas(pool, ['a', 'b', 'c', 'd', 'e', 'f', 'a', 'e', 'd']);
t('exhausted pool keeps only the stalest half', ids(r), ['b', 'c', 'f']);
t('flags the cycle', r.cycled, true);
t('ignores ledger ids outside the pool', ids(stalestIdeas(pool.slice(0, 2), ['a', 'b', 'x', 'a'])), ['b']);

// Replay the 2026-09 failure: 6-idea history category drawn a quarter of the
// time from a 41-idea pool. Simulate 80 picks and assert no idea returns
// within 20 picks (half the pool) of its previous use.
const bank = Array.from({ length: 41 }, (_, i) => ({ id: `idea-${i}` }));
let ledger = bank.map(i => i.id);
let minGap = Infinity;
for (let n = 0; n < 80; n++) {
  const { eligible } = stalestIdeas(bank, ledger);
  const pick = eligible[Math.floor(Math.random() * eligible.length)].id;
  const prev = ledger.lastIndexOf(pick);
  minGap = Math.min(minGap, ledger.length - prev);
  ledger = [...ledger, pick];
}
t('no idea repeats within half the pool', minGap >= 20, true);

/* ── 90-day rule ── */
const now = new Date('2026-06-30T12:00:00Z');
const daysAgo = (n) => new Date(now.getTime() - n * 86_400_000).toISOString();
const ideasX = [
  { id: 'x1', topic: 'pneu', people: ['Tibério Vasquel'] },
  { id: 'x2', topic: 'Pneu' },
  { id: 'x3', people: ['TIBERIO VASQUEL'] },
  { id: 'x4', topic: 'selim' },
  { id: 'x5' },
];
const led = (usedIds, picks) => ({ usedIds, ...(picks ? { picks } : {}) });
const recent = rotationPool(ideasX, led(['x1'], [{ id: 'x1', topic: 'pneu', people: ['Tibério Vasquel'], at: daysAgo(10) }]), now);
t('skips same id, topic and person within 90 days', ids(recent), ['x4', 'x5']);
t('never used is fresh', recent.status, 'fresh');
t('never used beats rested', ids(rotationPool(ideasX.slice(3), led(['x4'], [{ id: 'x4', at: daysAgo(200) }]), now)), ['x5']);
t('rested after 90 days', rotationPool([ideasX[3]], led(['x4'], [{ id: 'x4', at: daysAgo(91) }]), now).status, 'rested');
t('old ledger without picks still works', ids(rotationPool(ideasX, led(['x1', 'x2', 'x3', 'x4']), now)), ['x5']);
t('old ledger exhausted falls back to stalest half', ids(rotationPool(ideasX.slice(0, 4), led(['x1', 'x2', 'x3', 'x4']), now)), ['x1', 'x2']);
const forced = rotationPool([ideasX[3], ideasX[4]], led(['x4', 'x5'], [{ id: 'x4', at: daysAgo(40) }, { id: 'x5', at: daysAgo(5) }]), now);
t('nothing qualifies: least recently used', [ids(forced), forced.status], [['x4'], 'forced']);

/* ── ledger writes ── */
const before = { usedIds: ['a'], recentTitles: ['A'], recentCategories: ['humor'], recentShapes: ['single'], extra: { keep: 1 } };
const snapshot = JSON.stringify(before);
const after = recordPick(before, { id: 'x1', topic: 'pneu', people: ['N'] }, now);
t('records id, topic, people, at', after.picks, [{ id: 'x1', topic: 'pneu', people: ['N'], at: now.toISOString() }]);
t('idea without labels', recordPick({}, { id: 'z' }, now).picks[0], { id: 'z', topic: null, people: [], at: now.toISOString() });
t('record keeps unknown fields', after.extra, { keep: 1 });
t('record does not mutate', JSON.stringify(before), snapshot);
const rolled = removeLastPick({ ...after, usedIds: ['a', 'x1'], recentTitles: ['A', 'B'] }, 'x1');
t('rollback drops the pick and keeps the rest', [rolled.usedIds, rolled.picks, rolled.recentTitles, rolled.extra], [['a'], [], ['A'], { keep: 1 }]);
t('rollback refuses when not the latest', removeLastPick({ usedIds: ['x1', 'a'] }, 'x1'), null);
t('rollback on old ledger adds no picks field', 'picks' in removeLastPick({ usedIds: ['x1'] }, 'x1'), false);

/* ── pillars and labels ── */
t('pillar defaults', ['identity', 'history', 'advocacy', 'gear', 'humor'].map(category => ideaPillar({ category })),
  ['Black Identity', 'Black Identity', 'Black Identity', 'Cycling', 'Cycling']);
t('own pillar wins', ideaPillar({ category: 'gear', pillar: 'Technology' }), 'Technology');
t('pillar ids', ['Black Identity', 'Career After 40', 'Cycling', 'Nope'].map(pillarId), ['black-identity', 'career-growth', 'cycling', 'cycling']);
t('labels skip what the idea lacks', ideaLabels({ category: 'gear', people: [] }), { pillar: 'Cycling' });
t('labels pass what it has', ideaLabels({ category: 'gear', objective: 'Authority', topic: 'pneu', people: ['N'], sources: [{ claim: 'c', url: 'u' }] }),
  { pillar: 'Cycling', objective: 'Authority', topic: 'pneu', people: ['N'], sources: [{ claim: 'c', url: 'u' }] });

/* ── 26 picks over 90 days from a 66-idea bank ── */
const categories = ['humor', 'identity', 'history', 'gear'];
const bank66 = Array.from({ length: 66 }, (_, i) => ({
  id: `b${i}`, category: categories[i % 4], idea: `Ideia ${i}`, topic: `assunto-${i}`,
  ...(i % 4 === 2 ? { people: [`Pessoa Inventada ${i % 24}`] } : {}),
}));
let worstRepeats = 0, forcedCount = 0;
for (let run = 0; run < 200; run++) {
  let used = { usedIds: [], recentTitles: [], recentCategories: [], recentShapes: [] };
  const seen = [];
  for (let n = 0; n < 26; n++) {
    const at = new Date(now.getTime() + n * (90 / 26) * 86_400_000);
    const { idea, status } = pickIdea(bank66, used, at);
    if (status === 'forced') forcedCount++;
    seen.push(idea);
    used = recordPick({ ...used, usedIds: [...used.usedIds, idea.id], recentCategories: [...used.recentCategories, idea.category] }, idea, at);
  }
  const keys = seen.flatMap(i => [i.id, i.topic, ...(i.people ?? [])]);
  worstRepeats = Math.max(worstRepeats, keys.length - new Set(keys).size);
}
t('no id, topic or person repeats in 26 picks', [worstRepeats, forcedCount], [0, 0]);
// Same, starting from an old ledger where every idea was already used.
let oldUsed = { usedIds: bank66.map(i => i.id) };
const again = [];
for (let n = 0; n < 26; n++) {
  const at = new Date(now.getTime() + n * (90 / 26) * 86_400_000);
  const { idea } = pickIdea(bank66, oldUsed, at);
  again.push(idea.id);
  oldUsed = recordPick({ ...oldUsed, usedIds: [...oldUsed.usedIds, idea.id] }, idea, at);
}
t('no repeats from an exhausted old ledger', new Set(again).size, 26);

/* ── the scripts, run in a temp folder with a fake builder ── */
const here = path.dirname(fileURLToPath(import.meta.url));
function sandbox(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotation-'));
  for (const f of ['photo-day.mjs', 'pick-photo-topic.mjs', 'photo-day-format.mjs', 'topic-rotation.mjs']) {
    fs.copyFileSync(path.join(here, f), path.join(dir, f));
  }
  const all = { 'load-env.mjs': '', ...files };
  for (const [name, body] of Object.entries(all)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}
const runIn = (dir, script) => spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8' });
const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));

const broken = sandbox({ 'cycling-topics-bank.json': 'not json' });
for (const script of ['pick-photo-topic.mjs', 'photo-day.mjs']) {
  const r = runIn(broken, script);
  t(`${script}: failing pick exits 1 with Failed:`, [r.status, /^Failed: /m.test(r.stderr)], [1, true]);
}

const ledger0 = { usedIds: ['old'], recentTitles: ['O'], recentCategories: ['gear'], recentShapes: ['single'], picks: [], extra: 7 };
const oneIdea = { ideas: [{ id: 'h1', category: 'history', idea: 'Ideia', topic: 'assunto', people: ['N'], objective: 'Authority' }] };
const box = sandbox({
  'cycling-topics-bank.json': JSON.stringify(oneIdea),
  'cycling-topics-used.json': JSON.stringify(ledger0),
  'generate-carousel.mjs': "import fs from 'fs'; fs.writeFileSync('args.json', JSON.stringify({ args: process.argv.slice(2), labels: JSON.parse(process.env.IG_IDEA_LABELS) })); process.exit(1);",
});
const failed = runIn(box, 'photo-day.mjs');
t('failing build exits 1 with Failed:', [failed.status, /^Failed: /m.test(failed.stderr)], [1, true]);
const sent = read(box, 'args.json');
t('pillar id passed', sent.args[sent.args.indexOf('--pillar') + 1], 'black-identity');
t('labels passed', sent.labels, { pillar: 'Black Identity', objective: 'Authority', topic: 'assunto', people: ['N'] });
t('failed build restores the ledger', read(box, 'cycling-topics-used.json'), ledger0);

const corrupt = sandbox({ 'cycling-topics-bank.json': JSON.stringify(oneIdea), 'cycling-topics-used.json': '{oops' });
t('corrupt ledger is not overwritten', [runIn(corrupt, 'pick-photo-topic.mjs').status, fs.readFileSync(path.join(corrupt, 'cycling-topics-used.json'), 'utf8')], [1, '{oops']);

const spent = sandbox({ 'cycling-topics-bank.json': JSON.stringify(oneIdea), 'cycling-topics-used.json': JSON.stringify({ usedIds: ['h1'], picks: [{ id: 'h1', at: new Date().toISOString() }] }) });
const warned = runIn(spent, 'pick-photo-topic.mjs');
t('nothing qualifies: warns and still picks', [warned.status, /90/.test(warned.stderr), read(spent, 'photo-topic.json').bankId], [0, true, 'h1']);
for (const d of [broken, box, corrupt, spent]) fs.rmSync(d, { recursive: true, force: true });

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
