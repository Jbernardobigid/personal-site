/**
 * reply-to-comments.mjs
 * Auto-replies to Instagram comments matching a trigger keyword with a private
 * DM containing the report link. Triggered by the IG `comments` webhook field,
 * called from the n8n VPS workflow on each incoming comment event.
 *
 * No follow-check: Instagram's API has no endpoint to verify whether a commenter
 * follows the account, so every matching comment gets the DM. The reply message
 * can still ask the person to follow; it just can't be enforced.
 *
 * Per Meta's current docs (Instagram API with Instagram Login), a private reply
 * to a comment is sent through the unified messages endpoint, not a dedicated
 * private_replies edge: POST /{IG_USER_ID}/messages with a JSON body
 * { recipient: { comment_id }, message: { text } }. Meta allows exactly one
 * reply per comment, within 7 days of the comment.
 *
 * Input: the n8n workflow sends an envelope, never a direct message's text:
 *   { "envelope": 1, "raw": "<base64 of the exact webhook body>", "signature": "sha256=..." }
 *   { "envelope": 1, "dmSenders": [{ "id": "...", "at": 1700000000000 }] }
 * A bare Meta webhook body still works, for manual runs.
 *
 * Meta signs each body with the app secret. A wrong or missing signature is only
 * counted in webhook-signatures.json for now; IG_WEBHOOK_ENFORCE_SIGNATURE=1 turns
 * it into a refusal once the counts show that real events always match.
 *
 * Exits 1 when any reply failed, so n8n can raise an alert. n8n has already answered
 * Meta by then, so nothing is redelivered: the script does its own short retries.
 * Retrying is safe because Meta accepts only one private reply per comment.
 *
 * Usage:
 *   node reply-to-comments.mjs <payload.json>
 *   echo '{...}' | node reply-to-comments.mjs
 *
 * Requires: INSTAGRAM_ACCESS_TOKEN, INSTAGRAM_USER_ID, re-authed with the
 * instagram_business_manage_comments scope (the existing token only has
 * posting scopes — see docs/setup-meta-and-notion.md).
 * Keywords live in the TRIGGERS table below (one row per report). The optional
 * COMMENT_TRIGGER_KEYWORD / COMMENT_REPLY_MESSAGE env pair overrides the table
 * with a single keyword, kept for back-compat.
 */

import './load-env.mjs';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { requireEnv } from './post-to-instagram.mjs';
import { igDataDir } from './ig-data-dir.mjs';
import { saoPauloDay } from './ig-account-metrics.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LEDGER_PATH = path.join(__dirname, 'replied-comments.json');
const API_BASE = (process.env.INSTAGRAM_API_BASE || 'https://graph.facebook.com').replace(/\/$/, '');
const GRAPH = `${API_BASE}/v23.0`;

const RETRY_DELAYS_MS = [2_000, 10_000];

// One keyword per report. Adding a report means adding a row here and pushing: the
// publisher workflow pulls origin/main every 15 minutes between 07:00 and 22:59, so a
// push is live within that time. Keywords match accent-insensitively as whole words.
const TRIGGERS = [
  {
    keyword: 'censo',
    message: [
      'Oi! Aqui está o relatório completo, com todos os números e a metodologia:',
      'https://www.jorgebernardo.tech/relatorios/censo-de-nomes-ligados-a-escravidao/',
      '',
      'Se você ainda não segue a página, ficaria feliz em ter você por aqui.'
    ].join('\n')
  },
  {
    keyword: 'mitologia',
    message: [
      'Oi! Aqui está o relatório completo, com as 12 comparações, as fontes e os limites:',
      'https://www.jorgebernardo.tech/relatorios/o-que-apagaram-dos-nossos-deuses/',
      '',
      'Se você ainda não segue a página, ficaria feliz em ter você por aqui.'
    ].join('\n')
  }
];

// Back-compat: the single-keyword env pair still works and, when set, overrides
// the table above rather than sitting alongside it.
const ENV_KEYWORD = process.env.COMMENT_TRIGGER_KEYWORD;
const ENV_MESSAGE = process.env.COMMENT_REPLY_MESSAGE;
const ACTIVE_TRIGGERS = ENV_KEYWORD
  ? [{ keyword: ENV_KEYWORD.toLowerCase(), message: ENV_MESSAGE || TRIGGERS[0].message }]
  : TRIGGERS;

/* ── Idempotency ledger ──────────────────────────────────── */

function loadLedger() {
  try {
    const l = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
    return Array.isArray(l?.repliedCommentIds) ? l : { repliedCommentIds: [] };
  } catch { return { repliedCommentIds: [] }; }
}

function markReplied(commentId) {
  const l = loadLedger();
  if (!l.repliedCommentIds.includes(commentId)) {
    l.repliedCommentIds.push(commentId);
    writeJson(LEDGER_PATH, l);
  }
}

/* ── Webhook payload parsing ─────────────────────────────── */

/** 'ok' | 'mismatch' | 'missing' | 'no-secret' for Meta's X-Hub-Signature-256 header. */
export function checkSignature(rawBuffer, header, secret) {
  if (!secret) return 'no-secret';
  if (!header) return 'missing';
  const want = Buffer.from(`sha256=${crypto.createHmac('sha256', secret).update(rawBuffer).digest('hex')}`);
  const got = Buffer.from(String(header));
  return got.length === want.length && crypto.timingSafeEqual(got, want) ? 'ok' : 'mismatch';
}

/** Turns stdin into { payload, signature, dmSenders }, whatever shape it arrived in. */
export function openEnvelope(input, secret) {
  if (input?.envelope !== 1) return { payload: input, signature: 'not-checked', dmSenders: [] };
  const dmSenders = Array.isArray(input.dmSenders) ? input.dmSenders.filter((d) => d?.id) : [];
  if (!input.raw) return { payload: null, signature: 'not-checked', dmSenders };
  const raw = Buffer.from(input.raw, 'base64');
  return { payload: JSON.parse(raw.toString('utf8')), signature: checkSignature(raw, input.signature, secret), dmSenders };
}

/** The same person always gets the same code; without the secret it leads nowhere. */
export function anonymousSender(id, secret) {
  return crypto.createHmac('sha256', `dm-sender:${secret}`).update(String(id)).digest('hex').slice(0, 32);
}

/** Running totals per outcome: enough to decide on enforcement, no content kept. */
export function countSignature(counts, outcome, now = new Date()) {
  return {
    ...counts,
    [outcome]: (counts[outcome] ?? 0) + 1,
    ...(outcome === 'ok' ? {} : { lastNotOkAt: now.toISOString() }),
  };
}

/** Whole file or nothing: two events can arrive in the same second. */
function writeJson(file, data) {
  const partial = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(partial, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(partial, file);
}

// Counting is only diagnostic: whatever goes wrong here, the comment still gets its reply.
function recordSignature(outcome) {
  try {
    const file = path.join(igDataDir(), 'webhook-signatures.json');
    let counts = { since: new Date().toISOString() };
    try { counts = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT') console.warn(`Signature totals restarted: ${err.message}`); }
    writeJson(file, countSignature(counts, outcome));
  } catch (err) {
    console.warn(`Signature not counted: ${err.message}`);
  }
}

function stripAccents(s) {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// Returns the matching trigger (so the caller knows WHICH report to send), or
// null. First match wins, so keyword order in the table is the tie-breaker for
// a comment that somehow contains two of them.
export function matchTrigger(text) {
  if (!text) return null;
  const normalized = stripAccents(text.toLowerCase());
  return ACTIVE_TRIGGERS.find(t =>
    new RegExp(`\\b${stripAccents(t.keyword)}\\b`, 'i').test(normalized)
  ) || null;
}

export function extractComments(payload, igUserId) {
  const out = [];
  for (const entry of payload?.entry || []) {
    if (entry?.id && String(entry.id) !== String(igUserId)) continue;
    for (const change of entry?.changes || []) {
      if (change?.field !== 'comments') continue;
      const v = change.value;
      if (v?.id && v?.text) out.push(v);
    }
  }
  return out;
}

async function readPayload() {
  const file = process.argv[2];
  if (file) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/* ── Graph API ────────────────────────────────────────────── */

async function sendPrivateReply(token, igUserId, commentId, text) {
  const res = await fetch(`${GRAPH}/${igUserId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ recipient: { comment_id: commentId }, message: { text } })
  });
  const body = await res.json();
  if (!res.ok || body.error) {
    const msg = body.error ? `${body.error.type}: ${body.error.message}` : `HTTP ${res.status}`;
    const err = new Error(`Graph API POST /${igUserId}/messages failed — ${msg}`);
    err.permanent = res.status >= 400 && res.status < 500 && res.status !== 429;
    throw err;
  }
  return body;
}

/** Network errors, 429 and 5xx get another try; a refusal from Meta does not. */
export async function withRetries(run, { delays = RETRY_DELAYS_MS, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let i = 0; ; i++) {
    try { return await run(); }
    catch (err) {
      if (err.permanent || i >= delays.length) throw err;
      await wait(delays[i]);
    }
  }
}

/* ── DM counting ──────────────────────────────────────────── */

// Needs the metrics database, which arrives with the collector; until then it is a
// quiet no-op. Counting must never get in the way of answering a comment.
async function recordDmSenders(dmSenders, secret) {
  try {
    const { openStore } = await import('./ig-store.mjs');
    const store = openStore();
    try {
      for (const { id, at } of dmSenders) {
        store.saveDmSender({ day: saoPauloDay(new Date(at || Date.now())), senderHash: anonymousSender(id, secret) });
      }
    } finally { store.close?.(); }
    return dmSenders.length;
  } catch (err) {
    if (err.code !== 'ERR_MODULE_NOT_FOUND') console.warn(`DM count not saved: ${err.message}`);
    return 0;
  }
}

/* ── Main ────────────────────────────────────────────────── */

/** Exit code for a finished run: any failed reply must be visible to n8n. */
export const failedReplies = (results) => results.filter((r) => r.error);

async function main() {
  const { token, igUserId } = requireEnv();
  const secret = process.env.INSTAGRAM_APP_SECRET;
  const { payload, signature, dmSenders } = openEnvelope(await readPayload(), secret);
  if (dmSenders.length && secret) await recordDmSenders(dmSenders, secret);
  if (signature !== 'not-checked') {
    recordSignature(signature);
    if (signature !== 'ok') console.warn(`Webhook signature: ${signature}`);
    if (signature !== 'ok' && process.env.IG_WEBHOOK_ENFORCE_SIGNATURE === '1') {
      throw new Error(`webhook refused, signature ${signature}`);
    }
  }
  const comments = extractComments(payload, igUserId);

  if (comments.length === 0) {
    console.log(JSON.stringify({ success: true, processed: 0, reason: 'no comment changes in payload' }));
    return;
  }

  const ledger = loadLedger();
  const results = [];

  for (const comment of comments) {
    if (String(comment.from?.id) === String(igUserId)) {
      results.push({ commentId: comment.id, skipped: 'own comment' });
      continue;
    }
    if (ledger.repliedCommentIds.includes(comment.id)) {
      results.push({ commentId: comment.id, skipped: 'already replied' });
      continue;
    }
    const trigger = matchTrigger(comment.text);
    if (!trigger) {
      results.push({ commentId: comment.id, skipped: 'no keyword match' });
      continue;
    }

    try {
      await withRetries(() => sendPrivateReply(token, igUserId, comment.id, trigger.message));
      markReplied(comment.id);
      results.push({ commentId: comment.id, sent: true, keyword: trigger.keyword, to: comment.from?.username });
    } catch (err) {
      results.push({ commentId: comment.id, error: err.message });
    }
  }

  const failed = failedReplies(results);
  console.log(JSON.stringify({ success: failed.length === 0, processed: results.length, results }, null, 2));
  if (failed.length) throw new Error(`${failed.length} reply(ies) not sent: ${failed[0].error}`);
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  main().catch((err) => {
    console.error(`\nFailed: ${err.message}`);
    process.exit(1);
  });
}
