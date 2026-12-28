// api/_signup-source.js: where a signup came from, reduced to three short labels.
// Everything here is typed by the browser, so it is rewritten to a small alphabet and a
// maximum length before it is stored. No IP address and no full user agent leave here.

const UNKNOWN = 'unknown';
const UTM_PART_MAX = 40;
const PATH_MAX = 120;

const cleanUtm = (value) => (typeof value === 'string'
  ? value.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, UTM_PART_MAX)
  : '');

/**
 * "instagram/bio/campaign" for a tagged link, "/blog/posts/x.html" otherwise. A tag can
 * never start with "/", so the two kinds cannot be confused in a report.
 */
export function describeSource({ path, utm } = {}) {
  const source = cleanUtm(utm?.source);
  if (source) return [source, cleanUtm(utm.medium), cleanUtm(utm.campaign)].filter(Boolean).join('/');
  if (typeof path !== 'string' || !path.startsWith('/')) return UNKNOWN;
  return path.toLowerCase().replace(/[^a-z0-9/._-]+/g, '-').slice(0, PATH_MAX);
}

/** Two-letter country from Vercel's x-vercel-ip-country header. */
export function describeCountry(header) {
  return typeof header === 'string' && /^[a-z]{2}$/i.test(header) ? header.toUpperCase() : UNKNOWN;
}

// Order matters: most browsers also claim to be Chrome and Safari.
const BROWSER_FAMILIES = [
  ['automated', /headless|bot\b|crawler|spider|curl|wget|python|\bnode\b|axios|go-http|java\/|okhttp|libwww|scrapy/i],
  ['instagram', /Instagram/],
  ['facebook', /FBAN|FBAV/],
  ['samsung', /SamsungBrowser/],
  ['edge', /Edg(?:e|A|iOS)?\//],
  ['opera', /OPR\/|Opera/],
  ['firefox', /Firefox|FxiOS/],
  ['chrome', /Chrome|CriOS/],
  ['safari', /Safari/],
];

/** The browser family only: enough to tell a phone app from a script. */
export function describeBrowser(userAgent) {
  if (typeof userAgent !== 'string' || !userAgent) return UNKNOWN;
  const match = BROWSER_FAMILIES.find(([, pattern]) => pattern.test(userAgent));
  return match ? match[0] : 'other';
}
