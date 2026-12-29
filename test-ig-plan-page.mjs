/* Tests for what Jorge sees of the plan (ig-plan-page.mjs) and for the weekly run around
   it (ig-plan.mjs). Notion is a fake page in memory; every idea is invented. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { renderPlan, updatePlanPage } from './ig-plan-page.mjs';
import { parseArgs, runPlanner } from './ig-plan.mjs';
import { readPlan } from './ig-plan-file.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const errorOf = async (fn) => { try { await fn(); return null; } catch (err) { return err.message; } };
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-plan-'));
const folder = (name) => { const dir = path.join(temp, name); fs.mkdirSync(dir); return dir; };

/* ── the text ── */
const ideas = [
  { id: 'h1', category: 'history', idea: 'A prova que parou a cidade' }, { id: 'j1', category: 'humor', idea: 'O vento contra' },
  { id: 'j2', category: 'humor', idea: 'Sinais de que piorou' }, { id: 'c1', category: 'identity', idea: 'A camisa nova' },
];
const slot = (day, kind, ideaId, objective) => ({ id: `${day}-${kind}`, day, kind, ideaId, objective });
const plan = { version: 1, createdAt: '2030-01-06T21:00:00Z', weeks: [
  { start: '2029-12-31', slots: [slot('2030-01-06', 'reel', 'j9', 'Discovery')] },
  { start: '2030-01-07', slots: [
    slot('2030-01-07', 'static', 'h1', 'Authority'), slot('2030-01-08', 'reel', 'j1', 'Discovery'),
    slot('2030-01-11', 'reel', 'j2', 'Discovery'), slot('2030-01-13', 'reel', 'zz', 'Discovery'),
  ] },
] };
const { text, blocks } = renderPlan(plan, ideas, { from: '2030-01-07', changes: [{ day: '2030-01-08', kind: 'reel', from: 'c1', to: 'j1', reason: 'já foi usada em 02/01' }] });
t('the text', text.split('\n'), [
  'Plano do Instagram, de 07/01 a 13/01', '',
  'Semana de 07/01',
  '- Seg 07/01 · Foto · Authority · A prova que parou a cidade (h1)',
  '- Ter 08/01 · Reel · Discovery · O vento contra (j1)',
  '- Qui 10/01 · Foto · sem ideia livre no banco',
  '- Sex 11/01 · Reel · Discovery · Sinais de que piorou (j2)',
  '- Dom 13/01 · Reel · Discovery · a ideia zz não está mais no banco', '',
  'Mistura',
  '- Discovery: 3 (meta 3)', '- Authority: 1 (meta 1)', '- Conversion: 0 (meta 1)',
  '- Falta 1 ideia de Conversion para fechar a meta.',
  '- 1 dia sem ideia: Qui 10/01.',
  '- Mesma categoria duas vezes seguidas: Sex 11/01 (humor).', '',
  'Trocas',
  '- Ter 08/01: saiu "A camisa nova" (já foi usada em 02/01), entrou "O vento contra"',
]);
t('no long dash', /[\u2013\u2014]/.test(text + JSON.stringify(blocks)), false);
const textOf = (b) => b[b.type].rich_text.map((r) => r.text.content).join('');
const lines = text.split('\n').filter(Boolean).map((l) => l.replace(/^- /, ''));
t('the blocks say the same', blocks.map(textOf).filter((l) => lines.includes(l)), lines);
t('block types', [...new Set(blocks.map((b) => b.type))].sort(), ['bulleted_list_item', 'heading_2', 'heading_3', 'paragraph']);
t('plural and a full mix', [/Faltam 2 ideias/.test(renderPlan({ ...plan, weeks: [{ start: '2030-01-07', slots: [] }, { start: '2030-01-14', slots: [] }] }, ideas).text)], [true]);

/* ── the Notion page ── */
function fakePage(children = [], { failDelete = null, extra = 0 } = {}) {
  const page = { children: [...children], calls: [], n: 0 };
  page.request = async (method, url, body) => {
    page.calls.push(`${method} ${url.split('?')[0]}`);
    if (method === 'GET') {
      const from = Number(new URL(url, 'https://x').searchParams.get('start_cursor') ?? 0);
      const results = page.children.slice(from, from + 100);
      const more = from + 100 < page.children.length;
      return { results, has_more: more, next_cursor: more ? String(from + 100) : null };
    }
    if (method === 'PATCH') {
      if (body.children.length > 100) throw new Error('too many blocks');
      const made = body.children.map((b) => ({ id: `n${page.n++}`, has_children: false, text: textOf(b) }));
      const at = body.after ? page.children.findIndex((c) => c.id === body.after) + 1 : page.children.length;
      const rest = page.children.slice(at);
      page.children = [...page.children.slice(0, at), ...made, ...rest];
      return { results: [...made, ...rest.slice(0, extra)] };
    }
    const id = url.split('/').at(-1);
    if (id === failDelete) throw new Error('notion is down');
    page.children = page.children.filter((c) => c.id !== id);
    return {};
  };
  return page;
}
const own = (id, has_children = false) => ({ id, has_children });
const two = blocks.slice(0, 2);
const quiet = () => {};
const update = (page, stateFile, over = {}) => updatePlanPage({ pageId: 'P', blocks: two, stateFile, request: page.request, log: quiet, pauseMs: 0, ...over });
const idsOn = (page) => page.children.map((c) => c.id);
const stateIn = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

const file1 = path.join(folder('notion'), 'plan-page.json');
const page1 = fakePage([own('mine-above')]);
await update(page1, file1);
t('first run adds below what is there', [idsOn(page1), stateIn(file1)], [['mine-above', 'n0', 'n1'], { pageId: 'P', blockIds: ['n0', 'n1'] }]);
page1.children = [...page1.children, own('mine-below')];
await update(page1, file1);
t('second run swaps only its own blocks, in place', [idsOn(page1), stateIn(file1).blockIds], [['mine-above', 'n2', 'n3', 'mine-below'], ['n2', 'n3']]);
page1.children = page1.children.filter((c) => c.id !== 'n3');
await update(page1, file1);
t('a block deleted by hand is no problem', idsOn(page1), ['mine-above', 'n4', 'n5', 'mine-below']);
page1.children = page1.children.map((c) => (c.id === 'n5' ? own('n5', true) : c));
await update(page1, file1);
t('a block with notes nested in it stays', [idsOn(page1), stateIn(file1).blockIds], [['mine-above', 'n5', 'n6', 'n7', 'mine-below'], ['n6', 'n7']]);

const echo = fakePage([own('a'), own('b'), own('c')], { extra: 2 });
const file2 = path.join(folder('echo'), 'plan-page.json');
fs.writeFileSync(file2, JSON.stringify({ pageId: 'P', blockIds: ['a'] }));
await update(echo, file2);
t('blocks Notion merely echoes back are not taken as ours', [idsOn(echo), stateIn(file2).blockIds], [['n0', 'n1', 'b', 'c'], ['n0', 'n1']]);

const stuck = fakePage([own('a'), own('b')], { failDelete: 'a' });
const file3 = path.join(folder('stuck'), 'plan-page.json');
fs.writeFileSync(file3, JSON.stringify({ pageId: 'P', blockIds: ['a', 'b'] }));
t('a failed delete is an error', /notion is down/.test(await errorOf(() => update(stuck, file3))), true);
t('and is tried again next time', [idsOn(stuck), stateIn(file3).blockIds], [['a', 'n0', 'n1'], ['n0', 'n1', 'a']]);

const other = fakePage([own('a')]);
fs.writeFileSync(file3, JSON.stringify({ pageId: 'OLD', blockIds: ['a'] }));
await update(other, file3);
t('ids from another page are not touched', idsOn(other), ['a', 'n0', 'n1']);
fs.writeFileSync(file3, '{oops');
const untouched = fakePage([own('a')]);
t('unreadable list of own blocks: stop before writing', [/plan-page\.json/.test(await errorOf(() => update(untouched, file3))), untouched.calls], [true, []]);
const long = fakePage(Array.from({ length: 150 }, (_, i) => own(`x${i}`)));
const file4 = path.join(folder('long'), 'plan-page.json');
fs.writeFileSync(file4, JSON.stringify({ pageId: 'P', blockIds: ['x120'] }));
await update(long, file4, { blocks: Array.from({ length: 130 }, () => blocks[0]) });
t('long pages and long plans', [long.children.length, idsOn(long).indexOf('n0'), idsOn(long).indexOf('n129'), stateIn(file4).blockIds.length], [279, 120, 249, 130]);

/* ── the weekly run ── */
const many = (n, category, objective) => Array.from({ length: n }, (_, i) => ({ id: `${category}${i}`, category, objective, idea: `Ideia ${category} ${i}`, topic: `${category}-${i}`, people: [] }));
const bank = [...many(25, 'humor', 'Discovery'), ...many(20, 'advocacy', 'Discovery'), ...many(15, 'history', 'Authority'), ...many(15, 'identity', 'Authority'), ...many(9, 'community', 'Conversion')];
const run = async (dataDir, over = {}) => {
  const log = [];
  const summary = await runPlanner({
    ideas: bank, used: { usedIds: [], picks: [] }, cards: [], now: new Date('2030-01-06T21:00:00-03:00'), weeks: 4,
    dataDir, pageId: null, request: async () => { throw new Error('no network'); }, log: (l) => log.push(l), ...over,
  });
  return { summary, log: log.join('\n') };
};
const dry = folder('dry');
const dryRun = await run(dry, { dryRun: true });
t('dry run writes nothing and shows the plan', [fs.readdirSync(dry), /Semana de 07\/01/.test(dryRun.log)], [[], true]);
const real = folder('real');
const firstRun = await run(real);
t('writes the plan, skips Notion and says so', [fs.readdirSync(real), readPlan(path.join(real, 'plan.json')).plan.weeks.length, /NOTION_IG_PLAN_PAGE_ID/.test(firstRun.log)], [['plan.json'], 4, true]);
const saved = fs.readFileSync(path.join(real, 'plan.json'), 'utf8');
await run(real);
t('a second run keeps it', fs.readFileSync(path.join(real, 'plan.json'), 'utf8'), saved);
const notion = fakePage();
await run(real, { pageId: 'P', request: notion.request });
t('writes the page', [notion.children.length > 25, fs.readdirSync(real).sort()], [true, ['plan-page.json', 'plan.json']]);
const down = folder('down');
t('Notion down: plan saved, run fails', [/plan\.json is saved/.test(await errorOf(() => run(down, { pageId: 'P' }))), fs.readdirSync(down)], [true, ['plan.json']]);
fs.writeFileSync(path.join(real, 'plan.json'), '{oops');
const rebuilt = await run(real);
t('damaged plan: rebuilt, copy kept, reported', [readPlan(path.join(real, 'plan.json')).plan?.weeks.length, fs.readFileSync(path.join(real, 'plan.damaged.json'), 'utf8'), /danificado|cannot be read/.test(rebuilt.log)], [4, '{oops', true]);

/* ── arguments ── */
t('defaults', parseArgs([], '2030-01-06'), { dryRun: false, weeks: 4, from: '2030-01-07' });
t('all set', parseArgs(['--dry-run', '--weeks', '2', '--from', '2030-02-01'], '2030-01-06'), { dryRun: true, weeks: 2, from: '2030-02-01' });
for (const bad of [['--weeks', '0'], ['--weeks', 'x'], ['--weeks', '13'], ['--weeks'], ['--from', '2030-02-31'], ['--from', '01/02/2030'], ['--from', '2029-12-01'], ['--dryrun']]) {
  t(`refuses ${bad.join(' ')}`, typeof await errorOf(() => parseArgs(bad, '2030-01-06')), 'string');
}

/* ── the command itself, without any setup and so without network ── */
const here = path.dirname(fileURLToPath(import.meta.url));
const cli = (dir, ...args) => spawnSync(process.execPath, [path.join(here, 'ig-plan.mjs'), ...args], {
  encoding: 'utf8', env: { ...process.env, IG_DATA_DIR: dir, NOTION_API_KEY: '', NOTION_IG_DB_ID: '', NOTION_IG_PLAN_PAGE_ID: '' },
});
// Only where there is no .env: with one, the command would really read Notion.
if (!fs.existsSync(path.join(here, '.env'))) {
  const shown = path.join(temp, 'not-created');
  const ok = cli(shown, '--dry-run');
  t('--dry-run works without setup', [ok.status, /Plano do Instagram/.test(ok.stdout), fs.existsSync(shown)], [0, true, false]);
  const refused = cli(folder('cli'));
  t('a real run without the card list fails', [refused.status, /^Failed: .*NOTION_IG_DB_ID/m.test(refused.stderr)], [1, true]);
}
fs.rmSync(temp, { recursive: true, force: true });

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
