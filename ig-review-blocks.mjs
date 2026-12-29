/**
 * ig-review-blocks.mjs
 * The pieces the weekly review email is made of, and how numbers read in Portuguese.
 * Shared by its two halves, ig-review-render.mjs and ig-review-extras-render.mjs.
 */

export const h = (text) => ({ type: 'h', text });
export const sub = (text) => ({ type: 'sub', text });
export const p = (text) => ({ type: 'p', text });
/** linkText is what the HTML link says. The text version prints the address. */
export const li = (text, link = null, linkText = 'ver post') => ({ type: 'li', text, link, linkText });

export const num = (value) => (typeof value === 'number' ? value.toLocaleString('pt-BR', { maximumFractionDigits: 1 }) : 'n/d');
export const dayMonth = (day) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;
export const plural = (n, one, many) => `${num(n)} ${n === 1 ? one : many}`;
