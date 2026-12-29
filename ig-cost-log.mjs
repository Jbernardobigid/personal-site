/**
 * ig-cost-log.mjs
 * What each Claude and image call cost, so spend is measured and not estimated.
 * claude-models.mjs calls it after every request, which means the blog, newsletter and
 * LinkedIn jobs go through here too. Hence the one hard rule: nothing in this file may
 * throw into, delay or change the result of the call it is accounting for.
 *
 * Rows go to the metrics database (ig-store.mjs). When that is missing (GitHub Actions
 * runs Node 20, which has no node:sqlite) or refuses the write, the same row is appended
 * to costs.jsonl in igDataDir(), so whoever adds up the costs should read both.
 *
 * A model without a price here is logged with usd null and its token counts, plus a
 * warning. Never add a price that was not read off the provider's own page.
 */

import fs from 'fs';
import path from 'path';
import { igDataDir } from './ig-data-dir.mjs';

const MTOK = 1_000_000;

// USD per million tokens. https://platform.claude.com/docs/en/about-claude/pricing,
// read 2026-12-28. Cache reads are listed per model because the discount differs: 0.05x
// the input price on the 5.5 and 5.6 Opus and Sonnet, 0.1x elsewhere. The older Opus and
// Sonnet are here because a declined request can be answered by one (see claudeAttempts).
export const CLAUDE_PRICES = {
  'claude-opus-5-6':   { in: 4, out: 20, cacheRead: 0.20 },
  'claude-opus-5-5':   { in: 4, out: 20, cacheRead: 0.20 },
  'claude-opus-5':     { in: 5, out: 25, cacheRead: 0.50 },
  'claude-opus-4-8':   { in: 5, out: 25, cacheRead: 0.50 },
  'claude-sonnet-5-6': { in: 2, out: 10, cacheRead: 0.10 },
  'claude-sonnet-5-5': { in: 2, out: 10, cacheRead: 0.10 },
  'claude-sonnet-5':   { in: 2, out: 10, cacheRead: 0.20 },
  'claude-sonnet-4-6': { in: 3, out: 15, cacheRead: 0.30 },
  'claude-haiku-5-5':  { in: 0.10, out: 0.50, cacheRead: 0.01,
    longPrompt: { over: 100_000, in: 0.50, out: 2.50, cacheRead: 0.05 } },
  'claude-haiku-4-5':  { in: 1, out: 5, cacheRead: 0.10 },
};
const CACHE_WRITE_5M = 1.25;   // times the input price, every model
const CACHE_WRITE_1H = 2;

// https://developers.openai.com/api/docs/pricing, read 2026-12-28.
export const OPENAI_TEXT_PRICES = {
  'gpt-4o-mini': { in: 0.15, out: 0.60, cacheRead: 0.075 },
};
export const IMAGE_PRICES = {
  'gpt-image-2.6-sunburst': { textIn: 5, imageIn: 8, out: 30 },
};

const priceOf = (table, model) => {
  const id = String(model ?? '').replace(/-20\d{2}-?\d{2}-?\d{2}$/, '');   // a dated snapshot is the same model
  return Object.hasOwn(table, id) ? table[id] : null;
};

const claudeTokens = (usage) => ({
  in: usage?.input_tokens ?? 0,
  cache_read: usage?.cache_read_input_tokens ?? 0,
  cache_write: usage?.cache_creation_input_tokens ?? 0,
  out: usage?.output_tokens ?? 0,
});

/** USD for one `usage` object, or null when the model has no known price. */
export function claudeCostUSD(model, usage) {
  const listed = priceOf(CLAUDE_PRICES, model);
  if (!listed) return null;
  const n = claudeTokens(usage);
  const long = listed.longPrompt;
  const price = long && n.in + n.cache_read + n.cache_write > long.over ? long : listed;
  const write1h = Math.min(usage?.cache_creation?.ephemeral_1h_input_tokens ?? 0, n.cache_write);
  const write5m = n.cache_write - write1h;
  return round((n.in * price.in + n.cache_read * price.cacheRead + n.out * price.out
    + (write5m * CACHE_WRITE_5M + write1h * CACHE_WRITE_1H) * price.in) / MTOK);
}

/** USD for an image call, or null when the model or the text/image split is unknown. */
export function openAITextCostUSD(model, usage) {
  const price = priceOf(OPENAI_TEXT_PRICES, model);
  if (!price) return null;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  return round((((usage.prompt_tokens ?? 0) - cached) * price.in + cached * price.cacheRead + (usage.completion_tokens ?? 0) * price.out) / MTOK);
}

export function imageCostUSD(model, usage) {
  const price = priceOf(IMAGE_PRICES, model);
  const split = usage?.input_tokens_details;
  if (!price || typeof split?.text_tokens !== 'number' || typeof split?.image_tokens !== 'number') return null;
  return round((split.text_tokens * price.textIn + split.image_tokens * price.imageIn
    + (usage.output_tokens ?? 0) * price.out) / MTOK);
}

const round = (usd) => Math.round(usd * MTOK) / MTOK;

// A request declined before any output is billed only in some categories.
// https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/pricing
const FREE_DECLINES = new Set(['cyber', 'cryptanalysis', 'general_harms', null]);

/**
 * The attempts behind one response, as { model, usage, free }. With `fallbacks` on, a
 * declined request is answered by another model: the top-level usage then covers only the
 * answer, and usage.iterations lists every attempt, each at its own model's price.
 */
export function claudeAttempts(res) {
  const iterations = (res.usage.iterations ?? []).filter(Boolean);
  if (!iterations.length) {
    const free = res.stop_reason === 'refusal' && !res.usage.output_tokens && FREE_DECLINES.has(res.stop_details?.category ?? null);
    return [{ model: res.model, usage: res.usage, free }];
  }
  const handovers = new Map((res.content ?? [])
    .filter(b => b.type === 'fallback')
    .map(b => [b.from?.model, b.trigger?.category ?? null]));
  return iterations.map((usage, i) => {
    const model = usage.model ?? res.model;
    const refusedLast = res.stop_reason === 'refusal' && i === iterations.length - 1;
    const category = refusedLast ? res.stop_details?.category ?? null : handovers.get(model);
    const declined = refusedLast || handovers.has(model);
    return { model, usage, free: declined && !usage.output_tokens && FREE_DECLINES.has(category) };
  });
}

/* ── logger ────────────────────────────────────────────────── */

// Dynamic on purpose: a missing module or an old Node must not break the caller's import.
async function openDefaultStore() {
  const { openStore } = await import('./ig-store.mjs');
  return openStore();
}

const currentJob = () => process.env.IG_JOB || path.basename(process.argv[1] || 'unknown', '.mjs');

/**
 * Every dependency can be replaced for tests. `ref` names what the money was spent on
 * (generate-carousel.mjs sets IG_COST_REF to the post id).
 */
export function createCostLogger({
  loadStore = openDefaultStore,
  jsonlPath = () => path.join(igDataDir(), 'costs.jsonl'),
  warn = (message) => console.warn(message),
  now = () => new Date(),
  job = currentJob,
  ref = () => process.env.IG_COST_REF || null,
} = {}) {
  const warned = new Set();
  const warnOnce = (key, message) => {
    if (warned.has(key)) return;
    warned.add(key);
    warn(`  [cost-log] ${message}`);
  };

  let storePromise = null;
  async function save(row) {
    try {
      storePromise ??= loadStore();
      await (await storePromise).saveCost(row);
      return;
    } catch (err) {
      warnOnce('store', `metrics database not available, using costs.jsonl (${String(err?.message ?? err).split('\n')[0]})`);
    }
    fs.appendFileSync(jsonlPath(), `${JSON.stringify(row)}\n`, 'utf8');
  }

  async function record({ provider, model, kind, usd, tokens }) {
    if (usd === null) warnOnce(`price:${model}`, `no price for ${model}: logged with its tokens and no cost. Add it to ig-cost-log.mjs.`);
    // The store has no token columns, so without a price the counts travel in `ref`.
    const counts = Object.entries(tokens).map(([k, n]) => `${k}=${n}`).join(' ');
    const reference = usd === null ? [ref(), `tokens ${counts}`].filter(Boolean).join(' ') : ref();
    await save({ at: now().toISOString(), job: job(), provider, model, kind, usd, ref: reference });
  }

  // The promise to every caller: accounting can fail, the call it accounts for cannot.
  const neverThrow = async (work) => {
    try { await work(); } catch (err) {
      try { warnOnce('failed', `could not log a cost (${err.message})`); } catch { /* not even stderr works */ }
    }
  };

  return {
    /** @param {object} res  a Messages API response  @param {string} label  what the call was for */
    logClaudeCost: (res, label) => neverThrow(async () => {
      if (!res?.usage) return;
      for (const { model, usage, free } of claudeAttempts(res)) {
        const tokens = claudeTokens(usage);
        if (!Object.values(tokens).some(Boolean)) continue;
        await record({ provider: 'anthropic', model, kind: label, usd: free ? 0 : claudeCostUSD(model, usage), tokens });
      }
    }),
    /** @param {object} res  a Chat Completions response  @param {string} label */
    logOpenAITextCost: (res, label) => neverThrow(async () => {
      if (!res?.usage) return;
      const { model, usage } = res;
      const tokens = { in: usage.prompt_tokens ?? 0, out: usage.completion_tokens ?? 0 };
      await record({ provider: 'openai', model, kind: label, usd: openAITextCostUSD(model, usage), tokens });
    }),
    /** @param {{ model: string, usage: object, label: string }} call */
    logImageCost: ({ model, usage, label }) => neverThrow(async () => {
      if (!usage) { warnOnce('image-usage', `${model} returned no usage, so its cost is unknown`); return; }
      const tokens = { in: usage.input_tokens ?? 0, out: usage.output_tokens ?? 0 };
      await record({ provider: 'openai', model, kind: label, usd: imageCostUSD(model, usage), tokens });
    }),
  };
}

export const { logClaudeCost, logImageCost, logOpenAITextCost } = createCostLogger();
