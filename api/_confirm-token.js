// api/_confirm-token.js: the sealed, expiring token inside a confirmation link.
//
// It carries the address, because the email goes out before there is a contact to point
// at (see api/subscribe.js), and it carries it encrypted, because links end up in browser
// history and request logs. AES-256-GCM also authenticates: a token this site did not
// make, or that was changed, does not open. Nothing is stored.

import { createCipheriv, createDecipheriv, createHmac } from 'node:crypto';

// Mixed into the keys so the same secret can never open a token made for another purpose,
// or for an older format of this one.
const PURPOSE = 'newsletter-confirm:v1';
const CIPHER = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const TOKEN_SHAPE = /^[\w-]{40,1200}$/;
const INVALID = Object.freeze({ ok: false, reason: 'invalid' });

const hmac = (key, text) => createHmac('sha256', key).update(text).digest();

/**
 * The same input always gives the same token: the IV is derived from the content instead
 * of drawn at random. A repeated signup is then an identical email, which Resend answers
 * without sending. Two different contents never share an IV, which is what GCM needs.
 * @param {{ email: string, issuedOn: string, expiresAt: number, secret: string }} input
 *   issuedOn as YYYY-MM-DD, expiresAt in ms
 */
export function createConfirmToken({ email, issuedOn, expiresAt, secret }) {
  const content = JSON.stringify([issuedOn, expiresAt, email]);
  const iv = hmac(hmac(secret, `${PURPOSE}:iv`), content).subarray(0, IV_BYTES);
  const cipher = createCipheriv(CIPHER, hmac(secret, `${PURPOSE}:key`), iv, { authTagLength: TAG_BYTES });
  const sealed = Buffer.concat([cipher.update(content, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString('base64url');
}

function open(token, secret) {
  const bytes = Buffer.from(token, 'base64url');
  // Node skips stray characters when decoding. Only the exact spelling counts.
  if (bytes.toString('base64url') !== token || bytes.length <= IV_BYTES + TAG_BYTES) return null;
  const decipher = createDecipheriv(CIPHER, hmac(secret, `${PURPOSE}:key`), bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
  decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  try {
    const content = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
    return JSON.parse(content.toString('utf8'));
  } catch {
    return null;   // final() throws when the token was not sealed with this secret
  }
}

/** @returns {{ ok: true, email: string, issuedOn: string } | { ok: false, reason: 'invalid' | 'expired' }} */
export function readConfirmToken(token, secret, now) {
  const content = typeof token === 'string' && TOKEN_SHAPE.test(token) ? open(token, secret) : null;
  if (!content) return INVALID;
  const [issuedOn, expiresAt, email] = content;
  return expiresAt <= now ? { ok: false, reason: 'expired' } : { ok: true, email, issuedOn };
}
