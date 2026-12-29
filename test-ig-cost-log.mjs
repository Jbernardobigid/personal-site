/* Tests for the cost log, and for its hook in claude-models.mjs. The model clients are
   fakes and every file goes to a temp folder: nothing here calls a paid API. */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  claudeCostUSD, imageCostUSD, claudeAttempts, createCostLogger, CLAUDE_PRICES, IMAGE_PRICES,
} from './ig-cost-log.mjs';
import { writeText, writeJson, utilityJson, WRITER_MODEL, UTILITY_MODEL } from './claude-models.mjs';
import { OPENAI_IMAGE_MODEL } from './image-model.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const rejects = async (name, promise, re) => {
  try { await promise; fail++; console.log(`FAIL ${name}: did not throw`); }
  catch (e) { const ok = re.test(e.message); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: threw "${e.message}"`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-cost-'));
const M = 1_000_000;

/* ── prices ────────────────────────────────────────────────── */

t('the models in use have a price', [WRITER_MODEL, UTILITY_MODEL].filter(m => !CLAUDE_PRICES[m]), []);
t('the image model in use has a price', Boolean(IMAGE_PRICES[OPENAI_IMAGE_MODEL]), true);
t('opus: input and output', claudeCostUSD('claude-opus-5-5', { input_tokens: M, output_tokens: M }), 24);
t('opus: cache reads are 0.05x, not 0.1x', claudeCostUSD('claude-opus-5-5', { cache_read_input_tokens: M }), 0.2);
t('opus: 5-minute cache write', claudeCostUSD('claude-opus-5-5', { cache_creation_input_tokens: M }), 5);
t('opus: 1-hour cache write', claudeCostUSD('claude-opus-5-5', {
  cache_creation_input_tokens: M, cache_creation: { ephemeral_1h_input_tokens: M },
}), 8);
t('haiku: short prompt', claudeCostUSD('claude-haiku-5-5', { input_tokens: 100_000, output_tokens: M }), 0.51);
t('haiku: a prompt over 100k tokens pays the higher rates', claudeCostUSD('claude-haiku-5-5', { input_tokens: 200_000, output_tokens: M }), 2.6);
t('haiku: cached tokens count toward the 100k', claudeCostUSD('claude-haiku-5-5', { input_tokens: 1, cache_read_input_tokens: 100_000 }) > 0.004, true);
t('a dated model id is the same model', claudeCostUSD('claude-opus-5-5-20260901', { input_tokens: M }), 4);
t('unknown model: null, not zero and not a guess', claudeCostUSD('claude-next-9', { input_tokens: M }), null);
t('object keys are not models', claudeCostUSD('constructor', { input_tokens: M }), null);
t('image: text in, image out', imageCostUSD(OPENAI_IMAGE_MODEL, {
  input_tokens: M, output_tokens: M, input_tokens_details: { text_tokens: M, image_tokens: 0 },
}), 35);
t('image: image input is dearer', imageCostUSD(OPENAI_IMAGE_MODEL, {
  input_tokens: M, output_tokens: 0, input_tokens_details: { text_tokens: 0, image_tokens: M },
}), 8);
t('image: input that cannot be split is not guessed', imageCostUSD(OPENAI_IMAGE_MODEL, { input_tokens: 10, output_tokens: 10 }), null);
t('image: unknown model', imageCostUSD('gpt-image-99', { input_tokens: 1, output_tokens: 1, input_tokens_details: { text_tokens: 1, image_tokens: 0 } }), null);

/* ── a response served by a fallback model ─────────────────── */

const declined = (category, output = 0) => ({
  model: 'claude-opus-4-8', stop_reason: 'end_turn',
  content: [{ type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-4-8' }, trigger: { type: 'refusal', category } }],
  usage: { input_tokens: 5, output_tokens: 7, iterations: [
    { type: 'message', model: 'claude-opus-5-5', input_tokens: 100, output_tokens: output },
    { type: 'fallback_message', model: 'claude-opus-4-8', input_tokens: 5, output_tokens: 7 },
  ] },
});
t('plain response is one attempt', claudeAttempts({ model: 'm', content: [], usage: { input_tokens: 1 } }).length, 1);
t('fallback: one attempt per model', claudeAttempts(declined('bio')).map(a => a.model), ['claude-opus-5-5', 'claude-opus-4-8']);
t('declined before output, billed category', claudeAttempts(declined('bio')).map(a => a.free), [false, false]);
t('declined before output, free category', claudeAttempts(declined('cyber')).map(a => a.free), [true, false]);
t('declined partway is billed in any category', claudeAttempts(declined('cyber', 3)).map(a => a.free), [false, false]);
t('refused outright with no category is free', claudeAttempts({
  model: 'm', content: [], stop_reason: 'refusal', stop_details: { category: null }, usage: { input_tokens: 9, output_tokens: 0 },
})[0].free, true);

/* ── the logger ────────────────────────────────────────────── */

const at = new Date('2026-12-28T13:00:00Z');
const setup = (over = {}) => {
  const rows = [], warnings = [];
  const file = path.join(tmp, `costs-${Math.random().toString(36).slice(2)}.jsonl`);
  const logger = createCostLogger({
    loadStore: async () => ({ saveCost: (row) => rows.push(row) }),
    jsonlPath: () => file, warn: (m) => warnings.push(m), now: () => at, job: () => 'photo-day', ref: () => null, ...over,
  });
  const lines = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
  return { logger, rows, warnings, lines };
};
const res = (model, usage) => ({ model, content: [], stop_reason: 'end_turn', usage });

{
  const { logger, rows, warnings, lines } = setup();
  await logger.logClaudeCost(res('claude-opus-5-5', { input_tokens: 1000, output_tokens: 500 }), 'carousel caption');
  t('row matches the store contract', rows, [{
    at: '2026-12-28T13:00:00.000Z', job: 'photo-day', provider: 'anthropic', model: 'claude-opus-5-5', kind: 'carousel caption', usd: 0.014, ref: null,
  }]);
  t('store used: no file, no warning', [lines().length, warnings.length], [0, 0]);
  await logger.logImageCost({ model: OPENAI_IMAGE_MODEL, label: 'blog image', usage: { input_tokens: 1000, output_tokens: 1000, input_tokens_details: { text_tokens: 1000, image_tokens: 0 } } });
  t('image row', [rows[1].provider, rows[1].kind, rows[1].usd], ['openai', 'blog image', 0.035]);
  // The API answers with a dated model name. Cached tokens are part of prompt_tokens.
  await logger.logOpenAITextCost({ model: 'gpt-4o-mini-2024-07-18', usage: { prompt_tokens: 1_000_000, completion_tokens: 100_000, prompt_tokens_details: { cached_tokens: 200_000 } } }, 'research notes');
  t('openai text row', [rows[2].provider, rows[2].kind, rows[2].usd], ['openai', 'research notes', 0.195]);
  await logger.logOpenAITextCost({ model: 'gpt-4o-mini' }, 'x');
  t('no usage, no row', rows.length, 3);
}
{
  const { logger, rows, warnings } = setup();
  await logger.logClaudeCost(res('claude-next-9', { input_tokens: 1000, output_tokens: 500 }), 'x');
  await logger.logClaudeCost(res('claude-next-9', { input_tokens: 1, output_tokens: 1 }), 'x');
  t('unknown model: usd null', rows.map(r => r.usd), [null, null]);
  t('unknown model: the tokens are kept', rows[0].ref, 'tokens in=1000 cache_read=0 cache_write=0 out=500');
  t('unknown model: warned once', [warnings.length, /claude-next-9/.test(warnings[0])], [1, true]);
}
{
  const { logger, rows } = setup();
  await logger.logClaudeCost(declined('cyber'), 'x');
  t('fallback logged per attempt, unbilled one at zero', rows.map(r => [r.model, r.usd]), [['claude-opus-5-5', 0], ['claude-opus-4-8', 0.0002]]);
}
{
  const { logger, warnings, lines } = setup({ loadStore: async () => { throw new Error('Cannot find module'); } });
  await logger.logClaudeCost(res('claude-opus-5-5', { input_tokens: 1000, output_tokens: 0 }), 'a');
  await logger.logClaudeCost(res('claude-opus-5-5', { input_tokens: 1000, output_tokens: 0 }), 'b');
  t('no store: rows go to costs.jsonl', lines().map(l => [l.kind, l.usd]), [['a', 0.004], ['b', 0.004]]);
  t('no store: said once', warnings.length, 1);
}
{
  const { logger, lines } = setup({ loadStore: async () => ({ saveCost: () => { throw new Error('database is locked'); } }) });
  await logger.logClaudeCost(res('claude-opus-5-5', { input_tokens: 1000 }), 'a');
  t('store write fails: the row is not lost', lines().map(l => l.kind), ['a']);
}
{
  const { logger, warnings } = setup({
    loadStore: async () => { throw new Error('x'); }, jsonlPath: () => { throw new Error('read-only disk'); },
  });
  t('nowhere to write: resolves anyway', await logger.logClaudeCost(res('claude-opus-5-5', { input_tokens: 1 }), 'a'), undefined);
  t('nowhere to write: warned', warnings.some(w => /read-only disk/.test(w)), true);
}
{
  const { logger, rows, lines } = setup();
  for (const odd of [undefined, null, {}, { usage: null }, { model: 'm', usage: { iterations: [null] } }]) {
    t(`odd response never throws: ${JSON.stringify(odd)}`, await logger.logClaudeCost(odd, 'a'), undefined);
  }
  t('a response without usage logs nothing', [rows.length, lines().length], [0, 0]);
  const throwing = setup({ warn: () => { throw new Error('stderr closed'); } });
  t('a failing warning never throws', await throwing.logger.logClaudeCost(res('claude-next-9', { input_tokens: 1 }), 'a'), undefined);
}

/* ── the hook in claude-models.mjs ─────────────────────────── */

const fakeClient = (response) => {
  const calls = [];
  return { calls, messages: { create: async (body, options) => { calls.push({ body, options }); return response; } } };
};
const reply = (text, over = {}) => ({
  model: WRITER_MODEL, stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 },
  content: [{ type: 'thinking', thinking: '' }, { type: 'text', text }], ...over,
});
const schema = { type: 'object', properties: { a: { type: 'number' } }, required: ['a'], additionalProperties: false };
const messages = [{ role: 'user', content: 'oi' }];
const warn = console.warn;
console.warn = () => {};

process.env.IG_DATA_DIR = path.join(tmp, 'data');
{
  const response = reply('olá');
  const client = fakeClient(response);
  const out = await writeText(client, { label: 'x', messages });
  t('writeText returns the same response and text', [out.res === response, out.text, Object.keys(out)], [true, 'olá', ['res', 'text']]);
  t('writeText request unchanged', client.calls[0], {
    body: { model: WRITER_MODEL, max_tokens: 16000, fallbacks: 'default', output_config: { effort: 'high' }, messages },
    options: { headers: { 'anthropic-beta': 'server-side-fallback-2026-07-01' } },
  });
  t('the call was logged', fs.readdirSync(process.env.IG_DATA_DIR).length > 0, true);
}
{
  const client = fakeClient(reply('{"a":1}'));
  t('writeJson returns the parsed object', await writeJson(client, { label: 'x', schema, messages }), { a: 1 });
  t('writeJson request unchanged', client.calls[0].body, {
    model: WRITER_MODEL, max_tokens: 16000, fallbacks: 'default',
    output_config: { effort: 'high', format: { type: 'json_schema', schema } }, messages,
  });
}
{
  const client = fakeClient(reply('{"a":2}', { model: UTILITY_MODEL }));
  t('utilityJson returns the parsed object', await utilityJson(client, { label: 'x', schema, messages }), { a: 2 });
  t('utilityJson: cheap model, no fallbacks (Haiku has none)', [client.calls[0].body.model, 'fallbacks' in client.calls[0].body, client.calls[0].options], [UTILITY_MODEL, false, undefined]);
}
await rejects('refusal still throws', writeText(fakeClient(reply('', { stop_reason: 'refusal' })), { label: 'x', messages }), /declined/);
await rejects('truncation still throws', writeJson(fakeClient(reply('{', { stop_reason: 'max_tokens' })), { label: 'x', schema, messages }), /max_tokens/);
await rejects('bad JSON still throws', writeJson(fakeClient(reply('nope')), { label: 'x', schema, messages }), /valid JSON/);
await rejects('an API error is not hidden', writeText({ messages: { create: async () => { throw new Error('529 overloaded'); } } }, { label: 'x', messages }), /overloaded/);

// A data folder that cannot be created: the parent is a file.
const blocker = path.join(tmp, 'file');
fs.writeFileSync(blocker, 'x');
process.env.IG_DATA_DIR = path.join(blocker, 'data');
t('an unusable data folder does not reach the caller', (await writeText(fakeClient(reply('ok')), { label: 'x', messages })).text, 'ok');

console.warn = warn;
delete process.env.IG_DATA_DIR;
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may still hold a file open */ }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
