// api/subscribe.js — Vercel serverless function
// Takes a newsletter signup from the forms on the site (assets/newsletter.js).
//
//   RESEND_API_KEY              Resend API key (full access: it writes contacts)
//   RESEND_AUDIENCE_ID          the newsletter's audience, now called a segment
//   NEWSLETTER_CONFIRM_SECRET   the switch. Missing: the address is added as active, as
//                               it always was. Set (32+ characters): the contact starts
//                               unsubscribed and gets an email with a confirmation link,
//                               and only api/confirm.js can switch it on.
//   NEWSLETTER_FROM, SITE_URL   optional, same meaning as in the newsletter scripts
//
// With confirmation on, every valid address gets the same answer, after the same wait,
// and the same email, whether it is new, waiting, already on the list or gone. Anything
// else would let a stranger test who subscribes. One inbox gets one email a day.

import { clientIp, confirmConfig, createRateLimiter, isFormPost, readBody, siteUrl } from './_request.js';
import { createResendClient, ensurePending } from './_resend.js';
import { sendSignupLink } from './_confirm-email.js';
import { sendPage, signupPage } from './_confirm-page.js';
import { describeBrowser, describeCountry, describeSource } from './_signup-source.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_MAX = 254;
// "Name <a@b.co>" and lists pass the loose check above but are not one address.
const NOT_ONE_ADDRESS = /[<>()[\]\\,;:"]/;

// A script posts the moment it has the page. The time is reported by the browser, so
// this only stops the ones that don't bother to lie; assets/newsletter.js waits it out,
// so a fast typist never sees the refusal.
const MIN_ELAPSED_MS = 3000;
// A new address takes one Resend call more than a known one. Holding every answer to a
// minimum well above what the calls take keeps that from showing who is on the list.
const ANSWER_FLOOR_MS = 3000;

const INVALID_EMAIL = { status: 400, body: { ok: false, error: 'Email inválido.' } };
const NOT_NOW = { status: 502, body: { ok: false, error: 'Não foi possível inscrever agora. Tente de novo.' } };
const UNAVAILABLE = { status: 500, body: { ok: false, error: 'Serviço indisponível no momento.' } };
const TOO_FAST = { status: 400, body: { ok: false, error: 'Não deu para validar o envio. Espere alguns segundos e tente de novo.' } };
const NEEDS_SCRIPT = { status: 400, body: { ok: false, error: 'A inscrição precisa de JavaScript. Ligue o JavaScript no navegador, abra a página de novo e coloque seu email.' } };
const TOO_MANY = { status: 429, body: { ok: false, error: 'Muitas tentativas. Tente de novo em alguns minutos.' } };
const ADDED = { status: 200, body: { ok: true } };
const PENDING = { status: 200, body: { ok: true, pending: true } };

/** The original flow, unchanged: straight onto the list as active. */
async function addDirectly({ email, apiKey, audienceId, fetchImpl }) {
  try {
    const r = await fetchImpl(`https://api.resend.com/audiences/${audienceId}/contacts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, unsubscribed: false }),
    });
    if (r.ok) return ADDED;
    const detail = await r.text();
    // An already-subscribed email isn't an error — treat it as success.
    if (r.status === 409 || /already|exists|duplicate/i.test(detail)) return ADDED;
    console.error('subscribe: Resend error', r.status, detail);
  } catch (err) {
    console.error('subscribe: fetch failed', err);
  }
  return NOT_NOW;
}

/**
 * The confirmed flow: an email with the link and an inactive contact. The email comes
 * first because Resend's answer to it is the only shared record of who was already
 * written to today. An inbox that was, under another spelling, gets no second contact.
 */
async function askToConfirm({ email, body, req, env, secret, apiKey, audienceId, fetchImpl, now }) {
  const resend = createResendClient({ apiKey, fetchImpl });
  try {
    const sent = await sendSignupLink(resend, { email, secret, siteUrl: siteUrl(env), from: env.NEWSLETTER_FROM, now });
    if (!sent) return PENDING;
    await ensurePending(resend, {
      email,
      segmentId: audienceId,
      properties: {
        signup_source: describeSource(body),
        signup_country: describeCountry(req.headers['x-vercel-ip-country']),
        signup_browser: describeBrowser(req.headers['user-agent']),
      },
    });
    return PENDING;
  } catch (err) {
    console.error('subscribe: signup not completed:', err.message);
    return NOT_NOW;
  }
}

/** Decide the answer. Order matters: the cheap refusals come before any Resend call. */
async function answerSignup(req, { env, fetchImpl, now, sleep }) {
  const apiKey = env.RESEND_API_KEY;
  const audienceId = env.RESEND_AUDIENCE_ID;
  const confirm = confirmConfig(env);
  if (!apiKey || !audienceId || confirm.error) {
    console.error('subscribe:', confirm.error || 'missing RESEND_API_KEY or RESEND_AUDIENCE_ID');
    return UNAVAILABLE;
  }

  const body = readBody(req);
  // Honeypot: a hidden field real users never see. If it's filled, it's a bot, and it
  // gets the same answer as everyone else so it doesn't learn anything.
  if (typeof body.company === 'string' && body.company.trim() !== '') return confirm.enabled ? PENDING : ADDED;

  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!EMAIL_RE.test(email) || email.length > EMAIL_MAX) return INVALID_EMAIL;
  if (!confirm.enabled) return addDirectly({ email, apiKey, audienceId, fetchImpl });

  if (NOT_ONE_ADDRESS.test(email)) return INVALID_EMAIL;
  if (isFormPost(req)) return NEEDS_SCRIPT;   // only the script can report the time
  if (!Number.isFinite(body.elapsed) || body.elapsed < MIN_ELAPSED_MS) return TOO_FAST;

  const startedAt = now();
  const answer = await askToConfirm({ email, body, req, env, secret: confirm.secret, apiKey, audienceId, fetchImpl, now: startedAt });
  const remaining = ANSWER_FLOOR_MS - (now() - startedAt);
  if (remaining > 0) await sleep(remaining);
  return answer;
}

/** Dependencies are injected so the tests run without Resend, a clock or a network. */
export function createSubscribeHandler({
  env = process.env,
  fetchImpl = (...args) => fetch(...args),
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
} = {}) {
  const isRateLimited = createRateLimiter({ now });
  return async function handler(req, res) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({ ok: false, error: 'Method not allowed' });
    }
    const answer = isRateLimited(clientIp(req)) ? TOO_MANY : await answerSignup(req, { env, fetchImpl, now, sleep });
    if (isFormPost(req)) return sendPage(res, signupPage(answer));
    return res.status(answer.status).json(answer.body);
  };
}

export default createSubscribeHandler();
