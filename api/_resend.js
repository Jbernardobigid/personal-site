// api/_resend.js: the few Resend calls behind confirmed signup, used by the two
// functions and by the newsletter-*.mjs scripts at the repo root.
//
// Resend replaced Audiences with Segments in November 2025: a contact is now global and
// belongs to any number of segments, and a former audience id is that segment's id. So
// RESEND_AUDIENCE_ID is used here as the segment id. Two rules follow from "global":
// an existing contact is never switched off here, and joining the list means being
// active AND in the segment.

const API_BASE = 'https://api.resend.com';
const TIMEOUT_MS = 8000;

/** Every custom contact property the newsletter writes. Resend rejects a whole contact
 *  when it carries a key that was not created first: run newsletter-properties.mjs. */
export const CONTACT_PROPERTIES = Object.freeze([
  'signup_source', 'signup_country', 'signup_browser', 'confirmed_at', 'reconfirm_sent_at',
]);

export class ResendError extends Error {
  constructor(action, { status, data }) {
    // Resend may quote the address back in its message. It must not reach the logs.
    const message = String(data?.message || '').replace(/[^\s"'<>@]+@[^\s"'<>@]+/g, '[email]').slice(0, 200);
    super(`${action}: ${status} ${data?.name || ''} ${message}`.trim());
    this.name = 'ResendError';
    this.status = status;
    this.code = data?.name;
  }
}

/**
 * @param {{ apiKey: string, fetchImpl?: typeof fetch }} options
 * @returns {(method: string, path: string, body?: object, headers?: object) =>
 *   Promise<{ ok: boolean, status: number, data: any }>} rejects only on network failure
 */
export function createResendClient({ apiKey, fetchImpl = fetch }) {
  return async function resend(method, path, body, headers = {}) {
    const response = await fetchImpl(`${API_BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text }; }
    return { ok: response.ok, status: response.status, data };
  };
}

const contactPath = (key) => `/contacts/${encodeURIComponent(key).replace('%40', '@')}`;
const isAlreadyThere = ({ status, data }) => status === 409 || /already/i.test(data?.message || '');
const isRejectedInput = ({ status }) => status === 400 || status === 422;

/**
 * Write a contact, and write it again without its labels if Resend refuses it. A label
 * is worth less than a subscriber, but the reason is logged so it does not go unnoticed.
 */
async function writeContact(resend, method, path, body) {
  const result = await resend(method, path, body);
  if (result.ok || !body.properties || !isRejectedInput(result) || isAlreadyThere(result)) return result;
  console.error(new ResendError('contact properties refused, saving without them (run newsletter-properties.mjs)', result).message);
  const { properties, ...withoutProperties } = body;
  return resend(method, path, withoutProperties);
}

/** The contact, or null when there is none. */
async function findContact(resend, email) {
  const found = await resend('GET', contactPath(email));
  if (found.ok && found.data?.id) return found.data;
  if (found.status === 404) return null;
  throw new ResendError('contact lookup failed', found);
}

/** A custom property of a contact, which Resend returns as { value, type }. */
export function propertyOf(contact, key) {
  const property = contact.properties?.[key];
  return (typeof property === 'string' ? property : property?.value) || null;
}

/**
 * Make sure there is a contact for this address, created as unsubscribed when there is
 * none. An existing contact is left untouched, active or not.
 */
export async function ensurePending(resend, { email, segmentId, properties }) {
  if (await findContact(resend, email)) return;
  const created = await writeContact(resend, 'POST', '/contacts', {
    email, unsubscribed: true, segments: [{ id: segmentId }], properties,
  });
  // "Already there" means another request created it in between.
  if (!created.ok && !isAlreadyThere(created)) throw new ResendError('contact create failed', created);
}

/** Unsubscribed after a confirmation this link was already good for. Dates are days, so
 *  a tie counts as unsubscribed: staying off the list is the mistake that hurts nobody. */
function leftSince(contact, issuedOn) {
  const confirmedOn = propertyOf(contact, 'confirmed_at');
  return Boolean(contact.unsubscribed && confirmedOn && confirmedOn >= issuedOn);
}

/**
 * Put the contact in the newsletter segment and switch it on, in that order, so the
 * recorded confirmation is the last thing to happen. Safe to repeat, except for someone
 * who confirmed and then left: an old link must not undo that.
 * @returns {Promise<'done' | 'missing' | 'left'>}
 */
export async function activateContact(resend, { email, issuedOn, segmentId, day }) {
  const contact = await findContact(resend, email);
  if (!contact) return 'missing';
  if (leftSince(contact, issuedOn)) return 'left';
  const path = contactPath(contact.id);
  const segments = await resend('GET', `${path}/segments?limit=100`);
  if (!segments.ok) throw new ResendError('segment lookup failed', segments);
  if (!(segments.data?.data || []).some((segment) => segment.id === segmentId)) {
    const added = await resend('POST', `${path}/segments/${encodeURIComponent(segmentId)}`);
    if (!added.ok) throw new ResendError('segment add failed', added);
  }
  const updated = await writeContact(resend, 'PATCH', path, { unsubscribed: false, properties: { confirmed_at: day } });
  if (!updated.ok) throw new ResendError('contact activation failed', updated);
  return 'done';
}
