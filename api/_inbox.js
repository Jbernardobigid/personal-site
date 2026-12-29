// api/_inbox.js: which mailbox an address ends up in, for limiting how much mail one
// person can be sent. Never used as the address itself: people get what they typed.

import { createHmac } from 'node:crypto';

const GMAIL = new Set(['gmail.com', 'googlemail.com']);

/**
 * The mailbox behind an address. Anything after "+" is a tag on the same mailbox, and
 * Gmail also ignores dots, so one inbox has any number of spellings.
 * @param {string} email lower case
 */
export function inboxOf(email) {
  const at = email.lastIndexOf('@');
  const [name, domain] = [email.slice(0, at), email.slice(at + 1)];
  const untagged = name.split('+')[0] || name;
  return GMAIL.has(domain) ? `${untagged.replace(/\./g, '')}@gmail.com` : `${untagged}@${domain}`;
}

/** The mailbox as an opaque key, so no address shows up where keys are logged. */
export const inboxKey = (email, secret) =>
  createHmac('sha256', secret).update(`newsletter-inbox:v1:${inboxOf(email)}`).digest('hex');
