// api/_confirm-email.js: the two emails that ask for a confirmation, and how they are
// sent. JORGE APPROVES THIS TEXT. Nothing sends it until NEWSLETTER_CONFIRM_SECRET is
// set (signups) or newsletter-reconfirm.mjs is run with --send (current contacts).

import { signConfirmToken } from './_confirm-token.js';
import { ResendError } from './_resend.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const SIGNUP_LINK_DAYS = 7;
export const RECONFIRM_LINK_DAYS = 30;
export const DEFAULT_FROM = 'Jorge Bernardo <newsletter@jorgebernardo.tech>';

const escapeHtml = (text) => String(text)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** One text, two formats. `before` and `after` are plain paragraphs around the link. */
function buildEmail({ subject, before, button, after, confirmUrl }) {
  const signature = 'Jorge Bernardo';
  const text = [...before, `${button}:\n${confirmUrl}`, ...after, signature].join('\n\n');
  const paragraph = (line) => `<p style="margin:0 0 18px">${escapeHtml(line)}</p>`;
  const url = escapeHtml(confirmUrl);
  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<body style="margin:0;padding:32px 20px;background:#ffffff;color:#000000;font-family:Lora,Georgia,serif;font-size:17px;line-height:1.6">
<div style="max-width:520px;margin:0 auto">
${before.map(paragraph).join('\n')}
<p style="margin:0 0 10px"><a href="${url}" style="display:inline-block;padding:14px 26px;background:#5e412d;color:#ffffff;text-decoration:none">${escapeHtml(button)}</a></p>
<p style="margin:0 0 26px;font-size:13px;word-break:break-all"><a href="${url}" style="color:#5e412d">${url}</a></p>
${after.map(paragraph).join('\n')}
<p style="margin:0">${signature}</p>
</div>
</body>
</html>`;
  return { subject, text, html };
}

/** Sent to anyone who fills in the form. It has to be true for a new address, for one
 *  already on the list and for one somebody else typed, so the answer gives nothing away. */
export function buildConfirmationEmail({ confirmUrl }) {
  return buildEmail({
    subject: 'Confirme sua inscrição na minha newsletter',
    before: ['Oi,', 'Alguém colocou este email na newsletter do meu site. Se foi você, falta um clique.'],
    button: 'Confirmar inscrição',
    after: [`O link vale por ${SIGNUP_LINK_DAYS} dias. Se não foi você, pode ignorar este email. Sem o clique, nada muda.`],
    confirmUrl,
  });
}

/** Sent once to the people who were on the list before confirmation existed. */
export function buildReconfirmationEmail({ confirmUrl }) {
  return buildEmail({
    subject: 'Você quer continuar na minha newsletter?',
    before: [
      'Oi,',
      'Seu email está na lista da newsletter do jorgebernardo.tech. Estou conferindo quem ainda quer receber, porque prefiro uma lista pequena de gente que lê.',
      'Se é o seu caso, me diga com um clique.',
    ],
    button: 'Quero continuar',
    after: [`O link vale por ${RECONFIRM_LINK_DAYS} dias. Para sair, use o link "Cancelar inscrição" no fim de qualquer edição.`],
    confirmUrl,
  });
}

export const confirmUrlFor = (siteUrl, token) => `${siteUrl}/api/confirm?t=${token}`;

// Resend remembers an idempotency key for 24 hours and answers 409 when the same key
// comes back with another body, or while the first request is still running. Both mean
// this email was already taken care of.
const ALREADY_SENT = new Set(['invalid_idempotent_request', 'concurrent_idempotent_requests']);

/** Send one message with a key that makes a repeat harmless. */
export async function sendOnce(resend, { to, from, message, idempotencyKey }) {
  const result = await resend('POST', '/emails', { from: from || DEFAULT_FROM, to: [to], ...message },
    { 'Idempotency-Key': idempotencyKey });
  if (!result.ok && !(result.status === 409 && ALREADY_SENT.has(result.data?.name))) {
    throw new ResendError('confirmation email failed', result);
  }
}

/**
 * Email a signup link, at most once an hour per contact. The hour is part of the key,
 * and the expiry is counted from it, so a repeat is byte-identical and Resend drops it.
 * That keeps the form from being used to flood somebody else's inbox.
 */
export async function sendSignupLink(resend, { contactId, email, secret, siteUrl, from, now }) {
  const hour = Math.floor(now / HOUR_MS);
  const token = signConfirmToken({ contactId, expiresAt: (hour + 1) * HOUR_MS + SIGNUP_LINK_DAYS * DAY_MS, secret });
  await sendOnce(resend, {
    to: email, from,
    message: buildConfirmationEmail({ confirmUrl: confirmUrlFor(siteUrl, token) }),
    idempotencyKey: `newsletter-confirm/${contactId}/${hour}`,
  });
}
