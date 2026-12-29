/**
 * newsletter-sources.mjs
 * Where confirmed newsletter subscribers came from, for the weekly review. Pure functions
 * over contacts as Resend returns them (newsletter-reconfirm.mjs reads them).
 *
 * Only people who joined through the confirmation email count. Whoever was on the list
 * before it existed joined without being asked, so they are shown apart and never added.
 */

import { propertyOf } from './api/_resend.js';
import { saoPauloDay } from './ig-account-metrics.mjs';

/** The day new signups started to need a confirmation. */
export const CONFIRMATION_SINCE = '2026-12-29';

const SITE = (process.env.SITE_URL || 'https://www.jorgebernardo.tech').replace(/\/$/, '');
/** For the link sticker. A Story without this link cannot be told apart from other visits. */
export const STORIES_LINK = `${SITE}/?utm_source=instagram&utm_medium=stories&utm_campaign=a-intersecao#newsletter`;

/**
 * bio | stories | other | unknown. A signup without a tag only says which page it was on,
 * not what brought the person there, so it is unknown. Links in captions and comments
 * cannot be tapped on Instagram: those people arrive through the bio.
 */
export function placementOf(source) {
  if (!source || source === 'unknown' || source.startsWith('/')) return 'unknown';
  const [site, medium = ''] = source.split('/');
  if (site !== 'instagram') return 'other';
  if (medium === 'bio') return 'bio';
  return /^stor(?:y|ies)$/.test(medium) ? 'stories' : 'other';
}

/** Resend writes "2026-12-29 13:43:50.458026+00", which Date.parse() does not read. */
function createdDay(contact) {
  const time = Date.parse(String(contact.created_at ?? '').replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'));
  if (Number.isNaN(time)) throw new Error('Resend devolveu um contato sem data de criação');
  return saoPauloDay(new Date(time));
}

function countBy(values) {
  return values.reduce((counts, value) => ({ ...counts, [value]: (counts[value] ?? 0) + 1 }), {});
}

/**
 * @param {object[]} contacts  every contact of the list, active or not, with properties
 * @param {{ first: string, last: string }} ranges  the week, as YYYY-MM-DD in São Paulo
 */
export function signupStats(contacts, { first, last }) {
  const inWeek = (day) => Boolean(day) && day >= first && day <= last;
  const people = contacts.map((contact) => ({
    created: createdDay(contact), confirmed: propertyOf(contact, 'confirmed_at'),
    source: propertyOf(contact, 'signup_source'), active: !contact.unsubscribed,
  }));
  const fresh = people.filter((p) => p.created >= CONFIRMATION_SINCE);
  const older = people.filter((p) => p.created < CONFIRMATION_SINCE);
  const confirmed = fresh.filter((p) => inWeek(p.confirmed));
  return {
    confirmed: confirmed.length,
    byPlacement: { bio: 0, stories: 0, other: 0, unknown: 0, ...countBy(confirmed.map((p) => placementOf(p.source))) },
    otherTags: countBy(confirmed.filter((p) => placementOf(p.source) === 'other').map((p) => p.source)),
    waiting: fresh.filter((p) => inWeek(p.created) && !p.confirmed && !p.active).length,
    olderConfirmed: older.filter((p) => inWeek(p.confirmed)).length,
    olderActive: older.filter((p) => p.active && !p.confirmed).length,
  };
}
