/**
 * newsletter-properties.mjs: create the contact fields the signup writes in Resend.
 *
 * Resend refuses a whole contact when it carries a property key that was never created,
 * so these have to exist before NEWSLETTER_CONFIRM_SECRET is switched on. Until they do,
 * signups still work but lose their origin, and a confirmation leaves no date behind.
 * Safe to run again: it only creates what is missing.
 *
 *   node newsletter-properties.mjs            show what is missing (same as --dry-run)
 *   node newsletter-properties.mjs --apply    create it
 *
 * Env: RESEND_API_KEY
 */

import './load-env.mjs';
import path from 'path';
import { fileURLToPath } from 'url';
import { CONTACT_PROPERTIES, createResendClient, ResendError } from './api/_resend.js';

const PROPERTY_TYPE = 'string';

/** Newsletter fields that Resend does not have yet. Throws if one has another type. */
export async function missingProperties(resend) {
  const listed = await resend('GET', '/contact-properties?limit=100');
  if (!listed.ok) throw new ResendError('could not list contact properties', listed);
  const byKey = new Map((listed.data?.data || []).map((p) => [p.key, p.type]));
  const mistyped = CONTACT_PROPERTIES.filter((key) => byKey.has(key) && byKey.get(key) !== PROPERTY_TYPE);
  if (mistyped.length) {
    throw new Error(`these contact properties must be of type "${PROPERTY_TYPE}": ${mistyped.map((k) => `${k} (${byKey.get(k)})`).join(', ')}`);
  }
  return CONTACT_PROPERTIES.filter((key) => !byKey.has(key));
}

/** @returns {Promise<{ missing: string[], created: string[] }>} */
export async function ensureProperties(resend, { apply }) {
  const missing = await missingProperties(resend);
  const created = [];
  for (const key of apply ? missing : []) {
    const result = await resend('POST', '/contact-properties', { key, type: PROPERTY_TYPE });
    if (!result.ok) throw new ResendError(`could not create ${key}`, result);
    created.push(key);
  }
  return { missing, created };
}

async function main() {
  if (!process.env.RESEND_API_KEY) throw new Error('RESEND_API_KEY not set');
  const apply = process.argv.includes('--apply') && !process.argv.includes('--dry-run');
  const resend = createResendClient({ apiKey: process.env.RESEND_API_KEY });
  const { missing, created } = await ensureProperties(resend, { apply });
  if (!missing.length) console.log('Nothing to do: every contact property exists.');
  else if (apply) console.log(`Created: ${created.join(', ')}`);
  else console.log(`Dry run. Missing: ${missing.join(', ')}\nRun again with --apply to create them.`);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`\nFailed: ${err.message}`);
    process.exitCode = 1;
  });
}
