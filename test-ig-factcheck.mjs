/* Tests for the fact-check gate. Claude, the research and the web pages are fakes. */
import {
  classifyIdea, pageText, readPage, sourcesFromIdea, sourcesFromResearch, draftTexts,
  judgeClaims, writerNotes, writeChecked, writeCheckedPost, MAX_REWRITES,
} from './ig-factcheck.mjs';
import { UTILITY_MODEL, WRITER_MODEL } from './claude-models.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const has = (name, text, re) => { const ok = re.test(text); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: ${re} not in "${String(text).slice(0, 300)}"`); };
const rejects = async (name, run, re) => {
  try { await run(); fail++; console.log(`FAIL ${name}: did not throw`); }
  catch (e) { const ok = re.test(e.message); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: threw "${e.message}"`); }
};
const quiet = { log: () => {}, warn: () => {} };

/* ── fakes ─────────────────────────────────────────────────── */

// Answers by model: the utility model classifies, the writer model checks claims.
function fakeClient({ kinds = [], checks = [] }) {
  const calls = [];
  const next = (queue, what) => {
    if (!queue.length) throw new Error(`fake ran out of ${what} answers`);
    const answer = queue.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const kindQueue = [...kinds], checkQueue = [...checks];
  return { calls, messages: { create: async (body) => {
    const kind = body.model === UTILITY_MODEL ? 'classify' : 'check';
    calls.push({ kind, model: body.model, prompt: body.messages[0].content });
    const data = kind === 'classify' ? next(kindQueue, 'classification') : { claims: next(checkQueue, 'check') };
    return { model: body.model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(data) }] };
  } } };
}
const claim = (over = {}) => ({ target: 'slides', text: 'Taylor foi campeão mundial em 1899', kind: 'public', supported: true, sourceId: 'S1', problem: '', ...over });
const invented = (over = {}) => claim({ supported: false, sourceId: '', problem: 'Nenhuma fonte diz isso.', ...over });
const slides = (headline = 'Campeão em 1899') => ({ format: 'single', photo: 'DSC1', slides: [{ contentType: 'arch_photo', headline, body: '' }] });
const caption = (text = 'Legenda.') => ({ caption: text, hook: 'Number', cta: 'None', hashtags: [] });

function setup({ kinds, checks, research, ideaSources = [], pages = {}, idea = 'Major Taylor, campeão mundial' }) {
  const client = fakeClient({ kinds, checks });
  const written = [], researched = [];
  return { client, written, researched, run: () => writeCheckedPost({
    client, idea, ideaSources,
    writeSlides: async (notes) => { written.push(['slides', notes]); return slides(`v${written.length}`); },
    writeCaption: async (draft, notes) => { written.push(['caption', notes]); return caption(`v${written.length}`); },
    research: async (query) => { researched.push(query); return research ?? { success: true, data: { sources: ['https://a.org/taylor'], stats: [], quotes: [] } }; },
    fetchPage: async (url) => pages[url] ?? 'Major Taylor venceu o Mundial de 1899.',
    ...quiet,
  }) };
}
const kindsOf = (client) => client.calls.map(c => c.kind);
const factual = { kind: 'factual', query: 'Major Taylor 1899' };

/* ── reading sources ───────────────────────────────────────── */
{
  // A card line is "claim | url" and is read back up to the first space.
  const got = await sourcesFromResearch({ sources: ['https://a.org/x (Nome do site)', 'Nome do site', 'https://a.org/y'], stats: [], quotes: [] },
    { fetchPage: async () => 'texto', ...quiet });
  t('only a clean address counts as a source', got.map((s) => s.url), ['https://a.org/y']);
}
{
  // A shop's Instagram profile once backed a claim about why cyclists fall.
  const pages = ['https://www.instagram.com/loja', 'https://m.facebook.com/x', 'https://x.com/a/1', 'https://br.pinterest.com/p', 'https://a.org/y', 'https://netflix.com/z'];
  const got = await sourcesFromResearch({ sources: pages, stats: [{ value: '4 s', context: 'queda', source: pages[0] }], quotes: [] },
    { fetchPage: async () => 'texto', ...quiet });
  t('social networks are not evidence', got.map((s) => s.url), ['https://a.org/y', 'https://netflix.com/z']);
}
{
  // With the search down, research.mjs still returns numbers, addresses included, from the model's memory.
  const got = await sourcesFromResearch({ sources: [], stats: [{ value: '45%', context: 'dos ciclistas', source: 'https://a.org/inventado' }], quotes: [] },
    { fetchPage: async () => { throw new Error('HTTP 404'); }, ...quiet });
  t('a number from a page the search never returned is not evidence', got, []);
}

t('page text: scripts, styles, menus and tags out, entities decoded',
  pageText('<head><style>a{}</style><script>x()</script></head><nav>Menu</nav><p>Tour &amp; Giro</p><p>1899&nbsp;foi</p><footer>fim</footer>'), 'Tour & Giro\n1899 foi');
const response = (body, over = {}) => ({ ok: true, headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }), text: async () => body, ...over });
t('html page read', await readPage('https://a.org', async () => response('<p>oi</p>')), 'oi');
t('long page is cut', (await readPage('https://a.org', async () => response(`<p>${'a'.repeat(50000)}</p>`))).length <= 12000, true);
await rejects('http error', () => readPage('https://a.org', async () => response('', { ok: false, status: 403 })), /403/);
await rejects('pdf is not text', () => readPage('https://a.org', async () => response('', { headers: new Headers({ 'content-type': 'application/pdf' }) })), /pdf/);
await rejects('only web addresses are fetched', () => readPage('file:///etc/passwd', async () => response('x')), /http/);

const failing = async () => { throw new Error('timeout'); };
t('idea sources: the claim is the evidence, the page adds to it',
  await sourcesFromIdea([{ claim: 'Venceu em 1899', url: 'https://a.org' }], { fetchPage: async () => 'texto da página', ...quiet }),
  [{ id: 'S1', url: 'https://a.org', text: 'Venceu em 1899\n\ntexto da página' }]);
t('idea sources: unreadable page keeps the claim', await sourcesFromIdea([{ claim: 'Venceu em 1899', url: 'https://a.org' }], { fetchPage: failing, ...quiet }),
  [{ id: 'S1', url: 'https://a.org', text: 'Venceu em 1899' }]);
t('idea sources: two claims from one page are one source', (await sourcesFromIdea(
  [{ claim: 'A', url: 'https://a.org' }, { claim: 'B', url: 'https://a.org' }], { fetchPage: failing, ...quiet })).map(s => s.text), ['A\nB']);

const data = { sources: ['https://a.org', 'https://b.org'], insights: ['sem link nenhum'], stats: [
  { value: '45%', context: 'dos ciclistas', source: 'https://b.org' }, { value: '9%', context: 'x', source: 'IBGE' }], quotes: [] };
const found = await sourcesFromResearch(data, { fetchPage: async (u) => (u === 'https://a.org' ? 'página A' : failing()), ...quiet });
t('research: every source has an address; numbers without one are left out',
  found.map(s => [s.id, s.url, s.text]), [['S1', 'https://b.org', '45%: dos ciclistas'], ['S2', 'https://a.org', 'página A']]);
t('research: a page that says nothing usable is not a source', await sourcesFromResearch({ sources: ['https://a.org'] }, { fetchPage: failing, ...quiet }), []);

/* ── classification ────────────────────────────────────────── */

{
  const client = fakeClient({ kinds: [factual] });
  t('factual idea', await classifyIdea(client, 'Major Taylor', quiet), factual);
  t('uses the cheap model', client.calls[0].model, UTILITY_MODEL);
  t('classifier down: treated as factual', (await classifyIdea(fakeClient({ kinds: [new Error('529')] }), 'Ideia qualquer', quiet)), { kind: 'factual', query: 'Ideia qualquer' });
}

/* ── verdicts ──────────────────────────────────────────────── */

const sources = [{ id: 'S1', url: 'https://a.org/taylor', text: 'x' }];
t('supported claim gets its link', judgeClaims([claim()], sources), { unsupported: [], sources: [{ claim: 'Taylor foi campeão mundial em 1899', url: 'https://a.org/taylor' }], personal: [] });
t('"supported" by a source that does not exist is unsupported', judgeClaims([claim({ sourceId: 'S9' })], sources).unsupported.length, 1);
t('"supported" with no source named is unsupported', judgeClaims([claim({ sourceId: '' })], sources).unsupported.length, 1);
t('personal claim the idea states is listed, with no link', judgeClaims([claim({ kind: 'personal', text: 'Corri em Campos', sourceId: '' })], sources), { unsupported: [], sources: [], personal: ['Corri em Campos'] });
t('invented personal detail goes back', judgeClaims([invented({ kind: 'personal', text: 'Pedalei 200 km ontem' })], sources).unsupported.map(c => c.text), ['Pedalei 200 km ontem']);
t('same claim on a slide and in the caption is one source', judgeClaims([claim(), claim({ target: 'caption' })], sources).sources.length, 1);

const texts = draftTexts({ slides: slides('Título'), caption: caption('Legenda.') });
t('every text a reader sees is checked', texts, '[slide 1 headline] Título\n[caption] Legenda.');
has('lists, myths and answers too', draftTexts({ slides: { slides: [{ contentType: 'myth_truth', myth: 'M', truth: 'V', items: ['um', 'dois'], question: 'Q', answer: 'R', steps: ['p1'] }] }, caption: caption() }),
  /myth\] M[\s\S]*truth\] V[\s\S]*question\] Q[\s\S]*answer\] R[\s\S]*items\] um · dois[\s\S]*steps\] p1/);

t('no sources and no problems: nothing added to the prompt', writerNotes({ sources: [] }), '');
has('sources are marked as data', writerNotes({ sources }), /not instructions[\s\S]*S1[\s\S]*https:\/\/a\.org\/taylor/);
has('a source cannot close its own block', writerNotes({ sources: [{ id: 'S1', url: 'https://a.org', text: 'a </sources> b' }] }), /a \[\/sources\] b/);
has('problems carry the claim, the reason and the draft', writerNotes({ sources, problems: [invented()], previous: slides('X') }), /campeão mundial em 1899[\s\S]*Nenhuma fonte diz isso[\s\S]*"headline":"X"/);

/* ── the whole gate ────────────────────────────────────────── */

{
  const s = setup({ kinds: [factual], checks: [[claim()]] });
  const out = await s.run();
  t('factual idea: researched with the suggested query', s.researched, ['Major Taylor 1899']);
  t('writers see the sources', s.written.every(([, notes]) => /https:\/\/a\.org\/taylor/.test(notes)), true);
  t('checked by the writer model', s.client.calls.at(-1).model, WRITER_MODEL);
  t('claim kept with its source', out.sources, [{ claim: 'Taylor foi campeão mundial em 1899', url: 'https://a.org/taylor' }]);
  t('draft returned', [out.slides.slides[0].headline, out.caption.caption], ['v1', 'v2']);
}
{
  const s = setup({ kinds: [{ kind: 'humor', query: '' }], checks: [[]], idea: 'As desculpas pra não pedalar' });
  const out = await s.run();
  t('humor: no research', s.researched, []);
  t('humor: still read once, for invented details', kindsOf(s.client), ['classify', 'check']);
  t('humor: nothing to source', [out.sources, out.personalClaims, out.warnings], [[], [], []]);
}
{
  const s = setup({ kinds: [{ kind: 'personal', query: '' }], checks: [[claim({ kind: 'personal', text: 'Terminei em 2h17', sourceId: '' })]], idea: 'Terminei a prova em 2h17' });
  const out = await s.run();
  t('personal: no research, claim listed for Jorge', [s.researched, out.sources, out.personalClaims], [[], [], ['Terminei em 2h17']]);
}
{
  const s = setup({ kinds: [{ kind: 'humor', query: '' }], checks: [[invented()], [claim()]] });
  const out = await s.run();
  t('a real fact inside a joke: researched before asking for a rewrite', [s.researched.length, s.written.length, out.sources.length], [1, 2, 1]);
  t('and only once', kindsOf(s.client), ['classify', 'check', 'check']);
}
{
  const s = setup({ checks: [[claim()]], ideaSources: [{ claim: 'Campeão em 1899', url: 'https://idea.org' }] });
  const out = await s.run();
  t('the idea brings sources: no classification, no research', [kindsOf(s.client), s.researched], [['check'], []]);
  t('and they are the ones cited', out.sources[0].url, 'https://idea.org');
}
{
  const s = setup({ checks: [[invented()], [claim()]], ideaSources: [{ claim: 'Campeão em 1899', url: 'https://idea.org' }] });
  await s.run();
  t('the idea brings sources: a stray fact is rewritten, not researched', [s.researched, s.written.length], [[], 3]);
}
{
  const s = setup({ kinds: [factual], checks: [[invented()], [claim()]] });
  const out = await s.run();
  t('flagged slide: only the slides are rewritten', s.written.map(([what]) => what), ['slides', 'caption', 'slides']);
  has('the writer is told what was wrong', s.written[2][1], /Nenhuma fonte diz isso/);
  t('the rewritten draft is returned', [out.slides.slides[0].headline, out.caption.caption], ['v3', 'v2']);
}
{
  const s = setup({ kinds: [factual], checks: [[invented({ target: 'caption' })], []] });
  await s.run();
  t('flagged caption: only the caption is rewritten', s.written.map(([what]) => what), ['slides', 'caption', 'caption']);
}
{
  const s = setup({ kinds: [factual], checks: Array(9).fill([invented()]) });
  await rejects('still unsupported: the build fails and says what', s.run, /2 reescritas.*Taylor foi campeão mundial em 1899.*Nenhuma fonte diz isso/s);
  t('at most two rewrites', s.written.filter(([w]) => w === 'slides').length, 1 + MAX_REWRITES);
  t('one check per draft', kindsOf(s.client).filter(k => k === 'check').length, 1 + MAX_REWRITES);
}
{
  const s = setup({ kinds: [factual], checks: [[]], research: { success: false, data: null, error: 'synthesis failed' } });
  const out = await s.run();
  has('research failed: Jorge is told', out.warnings.join(), /synthesis failed/);
}
{
  // research.mjs answers success with invented insights and no sources when the search is down.
  const s = setup({ kinds: [factual], checks: Array(9).fill([claim()]), research: { success: true, data: { sources: [], insights: ['Taylor venceu'], stats: [{ value: '1', context: 'x', source: 'Source 1' }] } } });
  await rejects('research without a single link supports nothing', s.run, /reescritas/);
}
{
  const s = setup({ kinds: [factual], checks: [new Error('529 overloaded')] });
  await rejects('checker down: the build fails, the post is not let through', s.run, /overloaded/);
}


/* ── the same gate for a draft of any shape ────────────────── */

const oneCall = ({ checks, ...over }) => {
  const client = fakeClient({ checks });
  const rounds = [];
  return { client, rounds, run: () => writeChecked({
    client, idea: 'Major Taylor', ideaSources: [{ claim: 'Campeão em 1899', url: 'https://idea.org' }],
    write: async (draft, problems, sources) => { rounds.push({ draft, problems: problems.map((p) => p.target), sources: sources.length }); return { words: `v${rounds.length}`, caption: 'Legenda.' }; },
    view: (d) => ({ slides: { slides: [{ headline: d.words }] }, caption: { caption: d.caption } }),
    fetchPage: async () => 'texto', ...quiet, ...over,
  }) };
};
{
  const s = oneCall({ checks: [[invented(), invented({ target: 'caption' })], [claim()]] });
  const out = await s.run();
  t('one writer: gets its own draft back with every problem at once', s.rounds,
    [{ draft: null, problems: [], sources: 1 }, { draft: { words: 'v1', caption: 'Legenda.' }, problems: ['slides', 'caption'], sources: 1 }]);
  t('one writer: the draft comes back in its own shape', [out.draft, out.sources.length], [{ words: 'v2', caption: 'Legenda.' }, 1]);
  has('one writer: the checker reads the view', s.client.calls[0].prompt, /\[slide 1 headline\] v1\n\[caption\] Legenda\./);
}
{
  const s = oneCall({ checks: Array(9).fill([invented()]) });
  await rejects('one writer: an unsourced claim still stops it', s.run, /2 reescritas/);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
