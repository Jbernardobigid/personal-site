// api/confirm.js — Vercel serverless function
// The other end of the link that api/subscribe.js emails.
//
//   GET   checks the token and shows a button. It changes nothing, because mail
//         scanners and link previews open every link in an email on their own.
//   POST  checks the token again and switches the contact on.
//
// Uses the same environment as api/subscribe.js. Without NEWSLETTER_CONFIRM_SECRET no
// link can be valid and every request gets a 503.

import { clientIp, confirmConfig, createRateLimiter, readBody } from './_request.js';
import { activateContact, createResendClient } from './_resend.js';
import { verifyConfirmToken } from './_confirm-token.js';
import { confirmPage } from './_confirm-page.js';

// Higher than the signup form's: phones on one mobile network share an address, and
// everyone here already holds a link this site sent them.
const CONFIRM_RATE_LIMIT = 30;

const tokenFromUrl = (req) => new URL(req.url || '/', 'http://localhost').searchParams.get('t');

/** The day in São Paulo, YYYY-MM-DD. */
const saoPauloDay = (time) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(time));

async function activate({ contactId, env, fetchImpl, now }) {
  const segmentId = env.RESEND_AUDIENCE_ID;
  if (!env.RESEND_API_KEY || !segmentId) {
    console.error('confirm: missing RESEND_API_KEY or RESEND_AUDIENCE_ID');
    return 'failed';
  }
  try {
    const resend = createResendClient({ apiKey: env.RESEND_API_KEY, fetchImpl });
    const stillThere = await activateContact(resend, { contactId, segmentId, day: saoPauloDay(now()) });
    return stillThere ? 'done' : 'expired';
  } catch (err) {
    console.error('confirm: not activated:', err.message);
    return 'failed';
  }
}

/** Dependencies are injected so the tests run without Resend, a clock or a network. */
export function createConfirmHandler({ env = process.env, fetchImpl = (...args) => fetch(...args), now = Date.now } = {}) {
  const isRateLimited = createRateLimiter({ limit: CONFIRM_RATE_LIMIT, now });

  async function choosePage(req) {
    const confirm = confirmConfig(env);
    if (!confirm.enabled || confirm.error) {
      console.error('confirm:', confirm.error || 'NEWSLETTER_CONFIRM_SECRET is not set');
      return confirmPage('unavailable');
    }
    const isPost = req.method === 'POST';
    const token = isPost ? readBody(req).t : tokenFromUrl(req);
    const checked = verifyConfirmToken(token, confirm.secret, now());
    if (!checked.ok) return confirmPage(checked.reason);
    if (!isPost) return confirmPage('ask', token);
    if (isRateLimited(clientIp(req))) return confirmPage('busy', token);
    return confirmPage(await activate({ contactId: checked.contactId, env, fetchImpl, now }), token);
  }

  return async function handler(req, res) {
    if (!['GET', 'HEAD', 'POST'].includes(req.method)) {
      res.setHeader('Allow', 'GET, HEAD, POST');
      return res.status(405).send('Method not allowed');
    }
    const { status, html } = await choosePage(req);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    return res.status(status).send(html);
  };
}

export default createConfirmHandler();
