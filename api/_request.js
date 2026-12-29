// api/_request.js: what subscribe.js and confirm.js share about an incoming request.
// Vercel does not turn files that start with "_" into functions, so this is not a route.

// BEST EFFORT ONLY. This counter lives in one function instance's memory: it resets on
// every cold start and is not shared between instances, so a caller spread across
// instances is never limited. The enforced limit is the Vercel Firewall rate-limit rule
// on POST /api/subscribe (Vercel dashboard → Firewall), which runs at the edge before
// this code. Keep that rule in place; this only slows a burst that lands on one warm
// instance.
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED_IPS = 5000;

/** Counts hits per address. Returns a function that is true once an address is over. */
export function createRateLimiter({ limit = RATE_LIMIT, windowMs = RATE_WINDOW_MS, now = Date.now } = {}) {
  const hits = new Map();
  return function isRateLimited(ip) {
    const time = now();
    // Bound the map so a flood of distinct addresses cannot grow a warm instance's memory.
    if (hits.size >= MAX_TRACKED_IPS && !hits.has(ip)) {
      for (const [key, entry] of hits) if (time > entry.resetAt) hits.delete(key);
      if (hits.size >= MAX_TRACKED_IPS) hits.clear();
    }
    const previous = hits.get(ip);
    const entry = previous && time <= previous.resetAt
      ? { count: previous.count + 1, resetAt: previous.resetAt }
      : { count: 1, resetAt: time + windowMs };
    hits.set(ip, entry);
    return entry.count > limit;
  };
}

/** The caller's address. Used for the counter above and never stored or passed on. */
export function clientIp(req) {
  return req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
}

/** The body as an object, whether the platform parsed it or handed over the raw string.
 *  Vercel's req.body is a getter that throws on malformed JSON. */
export function readBody(req) {
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    return body && typeof body === 'object' ? body : {};
  } catch {
    return {};
  }
}

/** A form the browser sent by itself, without assets/newsletter.js. It shows the answer
 *  as a page, so that answer has to be readable. */
export const isFormPost = (req) =>
  /^application\/x-www-form-urlencoded\b/i.test(req.headers['content-type'] || '');

const MIN_SECRET_LENGTH = 32;

/**
 * The switch for confirmed signup. Missing means the feature is off. Present but too
 * short is a mistake, and must not quietly fall back to adding people unconfirmed.
 * @returns {{ enabled: false } | { enabled: true, secret: string } | { enabled: true, error: string }}
 */
export function confirmConfig(env) {
  const secret = (env.NEWSLETTER_CONFIRM_SECRET || '').trim();
  if (!secret) return { enabled: false };
  if (secret.length < MIN_SECRET_LENGTH) {
    return { enabled: true, error: `NEWSLETTER_CONFIRM_SECRET must have at least ${MIN_SECRET_LENGTH} characters` };
  }
  return { enabled: true, secret };
}

// www is the canonical host. Never built from the request's Host header, which the
// caller controls and which would let anyone mail out a link to their own site.
const DEFAULT_SITE_URL = 'https://www.jorgebernardo.tech';
export const siteUrl = (env) => (env.SITE_URL || DEFAULT_SITE_URL).replace(/\/$/, '');
