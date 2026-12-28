/**
 * newsletter-reconfirm.mjs: ask the people already on the newsletter to confirm, once.
 *
 * ONE-OFF. RUN ONLY AFTER JORGE APPROVED THE TEXT (api/_confirm-email.js). Anyone who
 * joined before confirmed signup existed was added without being asked, so nobody knows
 * how many of them are real. A click sets confirmed_at on the contact. Nothing here
 * switches anybody off: what happens to those who don't answer is a separate decision.
 *
 *   node newsletter-reconfirm.mjs
 *       Dry run (same as --dry-run). Reads the list and says how many are active, how
 *       many confirmed, how many were asked. Also the way to follow the answers later.
 *   node newsletter-reconfirm.mjs --send --phrase "enviar para 72 contatos"
 *       Sends. The dry run prints the phrase, which carries the current count.
 *
 * Before the first email it opens one link on the live site. If the secret here differs
 * from the one in Vercel, or api/confirm.js is not deployed, every link would be dead,
 * so the run stops. Each contact is marked with reconfirm_sent_at right after its email,
 * so a run that stops halfway can be started again.
 *
 * Env: RESEND_API_KEY, RESEND_AUDIENCE_ID, NEWSLETTER_CONFIRM_SECRET (same value as in
 *      Vercel), optional NEWSLETTER_FROM and SITE_URL
 */

import './load-env.mjs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createResendClient, ResendError } from './api/_resend.js';
import { confirmConfig, siteUrl as siteUrlFrom } from './api/_request.js';
import { signConfirmToken } from './api/_confirm-token.js';
import { buildReconfirmationEmail, confirmUrlFor, RECONFIRM_LINK_DAYS, sendOnce } from './api/_confirm-email.js';
import { missingProperties } from './newsletter-properties.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 100;
// Resend allows 10 requests a second for the whole team; the site needs some of them.
const PAUSE_MS = 250;

export function parseArgs(argv) {
  const at = argv.indexOf('--phrase');
  return {
    send: argv.includes('--send') && !argv.includes('--dry-run'),
    phrase: at >= 0 ? argv[at + 1] || '' : '',
  };
}

const phraseFor = (count) => `enviar para ${count} contatos`;
const maskEmail = (email) => email.replace(/^(.{0,2})[^@]*/, '$1***');
const propertyOf = (contact, key) => contact.properties?.[key]?.value || null;

async function listActive(deps) {
  const active = [];
  for (let after = ''; ;) {
    const page = await deps.resend('GET', `/segments/${deps.segmentId}/contacts?limit=${PAGE_SIZE}${after && `&after=${after}`}`);
    if (!page.ok) throw new ResendError('could not list the contacts', page);
    const contacts = page.data?.data || [];
    active.push(...contacts.filter((c) => !c.unsubscribed));
    if (!page.data?.has_more || !contacts.length) return active;
    after = contacts[contacts.length - 1].id;
    await deps.sleep(PAUSE_MS);
  }
}

/** The list endpoint leaves out custom properties, so each contact is read on its own.
 *  One unreadable contact stops the run: guessing could ask somebody twice. */
async function readContacts(deps) {
  const contacts = [];
  for (const { id } of await listActive(deps)) {
    await deps.sleep(PAUSE_MS);
    const contact = await deps.resend('GET', `/contacts/${id}`);
    if (!contact.ok) throw new ResendError(`could not read contact ${id}`, contact);
    contacts.push(contact.data);
  }
  return contacts;
}

/** Same day, same link: a repeat within Resend's 24-hour window is dropped by Resend. */
function linkFor(deps, contactId) {
  const midnight = Math.floor(deps.now() / DAY_MS) * DAY_MS;
  const token = signConfirmToken({ contactId, expiresAt: midnight + (RECONFIRM_LINK_DAYS + 1) * DAY_MS, secret: deps.secret });
  return { token, url: confirmUrlFor(deps.siteUrl, token) };
}

async function checkBeforeSending(deps, contacts) {
  if (!deps.secret) throw new Error('NEWSLETTER_CONFIRM_SECRET not set: the links could not be signed');
  const expected = phraseFor(contacts.length);
  if (deps.phrase !== expected) throw new Error(`nothing sent. To send, pass --phrase "${expected}"`);
  if (!contacts.length) return;
  const missing = await missingProperties(deps.resend);
  if (missing.length) throw new Error(`nothing sent: Resend is missing ${missing.join(', ')}. Run newsletter-properties.mjs --apply`);
  const { token, url } = linkFor(deps, contacts[0].id);
  const page = await deps.fetchPage(url);
  if (page.status !== 200 || !page.body.includes(token)) {
    throw new Error(`nothing sent: the live site does not accept these links (status ${page.status}). Check that api/confirm.js is deployed and that NEWSLETTER_CONFIRM_SECRET is the same here and in Vercel`);
  }
}

/** Send one email and mark the contact. `stop` means the next one would fail as well. */
async function askOne(deps, contact) {
  const who = maskEmail(contact.email);
  try {
    await sendOnce(deps.resend, {
      to: contact.email, from: deps.from,
      message: buildReconfirmationEmail({ confirmUrl: linkFor(deps, contact.id).url }),
      idempotencyKey: `newsletter-reconfirm/${contact.id}`,
    });
  } catch (err) {
    const isThisAddress = err.status === 400 || err.status === 422;
    return { sent: false, stop: !isThisAddress, error: `${who}: ${err.message}` };
  }
  const day = new Date(deps.now()).toISOString().slice(0, 10);
  const marked = await deps.resend('PATCH', `/contacts/${contact.id}`, { properties: { reconfirm_sent_at: day } })
    .catch((err) => ({ ok: false, status: 0, data: { message: err.message } }));
  if (marked.ok) return { sent: true, stop: false };
  return { sent: true, stop: true, error: `${who} got the email but is not marked. Run again today, or set reconfirm_sent_at on contact ${contact.id} by hand: ${new ResendError('mark failed', marked).message}` };
}

/**
 * @param {{ resend: Function, segmentId: string, secret?: string, siteUrl: string, from?: string,
 *   now: () => number, sleep: (ms: number) => Promise<void>, log: (line: string) => void,
 *   fetchPage: (url: string) => Promise<{ status: number, body: string }>,
 *   send?: boolean, phrase?: string }} deps
 */
export async function reconfirm(deps) {
  const active = await readContacts(deps);
  const confirmed = active.filter((c) => propertyOf(c, 'confirmed_at'));
  const waiting = active.filter((c) => !propertyOf(c, 'confirmed_at'));
  const toAsk = waiting.filter((c) => !propertyOf(c, 'reconfirm_sent_at'));
  const counts = { active: active.length, confirmed: confirmed.length, alreadyAsked: waiting.length - toAsk.length, toAsk: toAsk.length };
  deps.log(`Active: ${counts.active}. Confirmed: ${counts.confirmed}. Asked, no answer yet: ${counts.alreadyAsked}. Still to ask: ${counts.toAsk}.`);

  if (!deps.send) {
    const sample = buildReconfirmationEmail({ confirmUrl: `${deps.siteUrl}/api/confirm?t=...` });
    deps.log(`\nDry run, nothing sent. Each of the ${counts.toAsk} would get:\n\nSubject: ${sample.subject}\n\n${sample.text}\n`);
    deps.log(`To send: node newsletter-reconfirm.mjs --send --phrase "${phraseFor(counts.toAsk)}"`);
    return { ...counts, sent: 0, failed: [] };
  }

  await checkBeforeSending(deps, toAsk);
  const failed = [];
  let sent = 0;
  for (const contact of toAsk) {
    await deps.sleep(PAUSE_MS);
    const result = await askOne(deps, contact);
    if (result.sent) sent += 1;
    if (result.error) { failed.push(result.error); deps.log(`Problem: ${result.error}`); }
    if (result.stop) break;
  }
  deps.log(`Sent: ${sent} of ${toAsk.length}.`);
  return { ...counts, sent, failed };
}

async function main() {
  const { RESEND_API_KEY: apiKey, RESEND_AUDIENCE_ID: segmentId, NEWSLETTER_FROM: from } = process.env;
  if (!apiKey) throw new Error('RESEND_API_KEY not set');
  if (!segmentId) throw new Error('RESEND_AUDIENCE_ID not set');
  const confirm = confirmConfig(process.env);
  if (confirm.error) throw new Error(confirm.error);
  const result = await reconfirm({
    resend: createResendClient({ apiKey }), segmentId, from,
    secret: confirm.secret, siteUrl: siteUrlFrom(process.env),
    now: Date.now, log: console.log,
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    fetchPage: async (url) => { const r = await fetch(url); return { status: r.status, body: await r.text() }; },
    ...parseArgs(process.argv.slice(2)),
  });
  if (result.failed.length) throw new Error(`${result.failed.length} contact(s) need attention, see above`);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`\nFailed: ${err.message}`);
    process.exitCode = 1;
  });
}
