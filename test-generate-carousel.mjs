/* Tests for the parts of generate-carousel.mjs that talk to Claude. The unit tests use a
   fake client; the last section runs the real script with --dry-run against a fake
   Messages API on localhost, so nothing here costs money or writes a post. */
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { extractPostStructure, generateCaption } from './generate-carousel.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const has = (name, text, re) => { const ok = re.test(text); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: ${re} not found`); };
const hasNot = (name, text, re) => { const ok = !re.test(text); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: ${re} found`); };

const SLIDES = { format: 'single', photo: '', slides: [{ slideNum: 1, contentType: 'quote', headline: 'Pneu cheio não é pneu certo', body: '' }] };
const CAPTION = { caption: 'Passei anos enchendo o pneu até o limite — errado.\n\nE você, qual pressão usa?\n\n#ciclismo #pneu', hook: 'Contrast', cta: 'Question', hashtags: ['#PressaoDoPneu', '#CiclismoUrbano', '#Pneu28mm'] };
const reply = (data) => ({ model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(data) }] });
const fakeClient = (data) => {
  const prompts = [];
  return { prompts, messages: { create: async (body) => { prompts.push(body.messages[0].content); return reply(data); } } };
};
const post = { title: 'A pressão certa do pneu', excerpt: '', pillarId: 'cycling', plainText: 'A pressão certa do pneu' };

/* ── slides ────────────────────────────────────────────────── */
{
  // linkedin-media.mjs calls it like this and must keep getting the same prompt.
  const client = fakeClient(SLIDES);
  await extractPostStructure(client, post, { hasBlogPost: false, forcedFormat: 'carousel' });
  has('LinkedIn: closing slide wording is untouched', client.prompts[0], /headline = "Salva pra não perder"/);
  has('LinkedIn: fact rule is untouched', client.prompts[0], /already given in the topic text above\. NEVER add/);
  hasNot('LinkedIn: no undefined or null in the prompt', client.prompts[0], /undefined|\bnull\n/);
}
{
  const client = fakeClient(SLIDES);
  await extractPostStructure(client, post, { hasBlogPost: false, factNotes: '\n\nSOURCES: fonte de teste', closingRule: '- CLOSING SLIDE rule' });
  const [prompt] = client.prompts;
  has('Instagram: the sources follow the topic', prompt, /TOPIC IDEA:\nA pressão certa do pneu\n\nSOURCES: fonte de teste/);
  has('Instagram: the closing rule is in', prompt, /- CLOSING SLIDE rule/);
  hasNot('Instagram: the generic save ask is gone', prompt, /Salva pra não perder/);
  has('Instagram: slides still may not mention the bio', prompt, /NEVER write "Link na bio"/);
  has('Instagram: facts may come from the sources', prompt, /topic text or the SOURCES above/);
  has('Instagram: no invented details about Jorge', prompt, /never invent a detail about Jorge/i);
}

/* ── caption ───────────────────────────────────────────────── */
{
  const client = fakeClient(CAPTION);
  const got = await generateCaption(client, post, 'single', {
    hasBlogPost: false, objective: 'Authority', cover: 'Pneu cheio não é pneu certo', recentTags: [['#A1a', '#B2b']], factNotes: '\n\nSOURCES: fonte de teste',
  });
  const [prompt] = client.prompts;
  t('caption: no em dash, no hashtags', got.caption, 'Passei anos enchendo o pneu até o limite, errado.\n\nE você, qual pressão usa?');
  t('caption: labels and tags come along', [got.hook, got.cta, got.hashtags], ['Contrast', 'Question', CAPTION.hashtags]);
  has('caption: opens with the date', prompt, /DATA DE HOJE/);
  has('caption: overused openings are banned', prompt, /do NOT open with[^\n]*"Aprendi"[^\n]*"Na minha experiência"/i);
  hasNot('caption: they are no longer examples', prompt, /First person \("Aprendi que/);
  hasNot('caption: is not asked for experiences it would have to invent', prompt, /Mix personal experience/);
  has('caption: the ask follows the objective', prompt, /Goal of this post: conversation/);
  has('caption: sources are in', prompt, /SOURCES: fonte de teste/);
  has('caption: knows the cover', prompt, /Pneu cheio não é pneu certo/);
  has('caption: sees the recent hashtag sets', prompt, /#A1a #B2b/);
}
{
  const client = fakeClient(CAPTION);
  await generateCaption(client, { ...post, excerpt: 'Resumo' }, 'reframe', { hasBlogPost: true });
  has('blog post: sends people to the bio', client.prompts[0], /na bio|newsletter|podcast/i);
  has('reframe: caption restates the flip', client.prompts[0], /Não é sobre X/);
}

/* ── the script itself ─────────────────────────────────────── */

const ideaLabels = (port) => JSON.stringify({
  pillar: 'Technology', objective: 'Authority', topic: 'pressao-do-pneu', people: [],
  sources: [{ claim: 'Pneus largos pedem menos pressão', url: `http://127.0.0.1:${port}/fonte` }],
});
const listing = () => ['carousels', 'post-caption.txt', 'carousel-meta.json', 'carousel-usage.json']
  .map((f) => { const p = path.join(__dirname, f); return fs.existsSync(p) ? `${f} ${fs.statSync(p).mtimeMs}` : `${f} -`; });

/** Runs the script against a fake API. `claims` is what the fact-checker answers, every time. */
async function dryRun(claims) {
  const calls = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') { res.setHeader('content-type', 'text/html'); return res.end('<p>Pneus largos pedem menos pressão.</p>'); }
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const prompt = JSON.parse(body).messages[0].content;
      const kind = /You are the fact-checker/.test(prompt) ? 'check' : /Write an Instagram caption/.test(prompt) ? 'caption' : 'slides';
      calls.push(kind);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(reply({ check: { claims }, caption: CAPTION, slides: SLIDES }[kind])));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-dry-'));
  const child = spawn(process.execPath, ['generate-carousel.mjs', '--topic', 'A pressão certa do pneu', '--pillar', 'cycling', '--dry-run'], {
    cwd: __dirname,
    env: { ...process.env, ANTHROPIC_API_KEY: 'fake', ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, IG_DATA_DIR: dataDir, IG_IDEA_LABELS: ideaLabels(port) },
  });
  let out = '', err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const code = await new Promise((done) => child.on('close', done));
  server.close();
  const saved = fs.readdirSync(dataDir);
  fs.rmSync(dataDir, { recursive: true, force: true });
  return { code, out, err, calls, saved };
}

const sourced = { target: 'slides', text: 'Pneu largo pede menos pressão', kind: 'public', supported: true, sourceId: 'S1', problem: '' };
{
  const before = listing();
  const run = await dryRun([sourced]);
  t('dry run: succeeds', run.code, 0);
  t('dry run: writes, then checks, with no search', run.calls, ['slides', 'caption', 'check']);
  t('dry run: leaves files and history alone', [listing(), run.saved.filter((f) => f !== 'costs.jsonl')], [before, []]);
  const labels = JSON.parse(/labels\.json:\s*(\{[\s\S]*?\n\})/.exec(run.out)?.[1] ?? '{}');
  t('dry run: labels are the idea\'s, not --pillar', [labels.pillar, labels.objective, labels.topic], ['Technology', 'Authority', 'pressao-do-pneu']);
  t('dry run: claim keeps its source', labels.sources?.[0]?.claim, 'Pneu largo pede menos pressão');
  has('dry run: shows caption and hashtags', run.out, /qual pressão usa\?\n\n#PressaoDoPneu #CiclismoUrbano #Pneu28mm #JorgeBernardo/);
}
{
  const run = await dryRun([{ ...sourced, supported: false, sourceId: '', problem: 'Nenhuma fonte diz isso.' }]);
  t('unsupported claim: build fails', run.code, 1);
  has('unsupported claim: clear message', run.err, /Failed: .*2 reescritas.*Pneu largo pede menos pressão/);
  t('unsupported claim: two rewrites, no more', run.calls.filter((c) => c === 'slides').length, 3);
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
