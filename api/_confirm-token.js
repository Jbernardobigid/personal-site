// api/_confirm-token.js: the signed, expiring token inside a confirmation link.
//
// It names the Resend contact by id and not by address, so no email ends up in a URL,
// in browser history or in request logs. Nothing is stored: a valid signature is the
// proof that this site sent the link.

import { createHmac, timingSafeEqual } from 'node:crypto';

// Mixed into the signature so the same secret can never validate a token made for
// another purpose, or for an older format of this one.
const PURPOSE = 'newsletter-confirm:v1';
const TOKEN_SHAPE = /^([\w-]{8,64})\.([0-9a-z]{1,12})\.([\w-]{43})$/;

const signature = (payload, secret) =>
  createHmac('sha256', secret).update(`${PURPOSE}:${payload}`).digest('base64url');

/** @param {{ contactId: string, expiresAt: number, secret: string }} input expiresAt in ms */
export function signConfirmToken({ contactId, expiresAt, secret }) {
  const payload = `${contactId}.${Math.floor(expiresAt / 1000).toString(36)}`;
  const token = `${payload}.${signature(payload, secret)}`;
  if (!TOKEN_SHAPE.test(token)) throw new Error('cannot sign a confirmation token for this contact id');
  return token;
}

/** @returns {{ ok: true, contactId: string } | { ok: false, reason: 'invalid' | 'expired' }} */
export function verifyConfirmToken(token, secret, now) {
  const match = typeof token === 'string' ? token.match(TOKEN_SHAPE) : null;
  if (!match) return { ok: false, reason: 'invalid' };
  const [, contactId, expiry, given] = match;
  const expected = signature(`${contactId}.${expiry}`, secret);
  // Same length by construction: the shape above only accepts 43 characters.
  if (!timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return { ok: false, reason: 'invalid' };
  if (Number.parseInt(expiry, 36) * 1000 <= now) return { ok: false, reason: 'expired' };
  return { ok: true, contactId };
}
