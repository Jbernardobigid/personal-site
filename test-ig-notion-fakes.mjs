/* Fakes shared by the Notion sync and label tests. Run alone it only checks itself:
   run-tests.mjs picks up every test-*.mjs. */
import path from 'path';
import { fileURLToPath } from 'url';

let pass = 0, fail = 0;
export const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
export const done = () => {
  console.log(`${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
};

/** Write shape -> read shape, as the API returns it. */
function read(value) {
  const [type] = Object.keys(value);
  if (type === 'rich_text' || type === 'title') {
    return { type, [type]: value[type].map((x) => ({ type: 'text', ...x, plain_text: x.text.content })) };
  }
  return { type, ...value };
}
const readAll = (props) => Object.fromEntries(Object.entries(props).map(([k, v]) => [k, read(v)]));

let ids = 0;
export const card = (props = {}) => ({
  id: `page-${++ids}`, created_time: '2030-01-01T00:00:00Z',
  properties: readAll({ Status: { select: { name: 'Published' } }, ...props }),
});

const plain = (p) => (p?.rich_text || []).map((x) => x.plain_text).join('').trim();
const matches = (page, filter) => {
  if (!filter) return true;
  if (filter.or) return filter.or.some((f) => matches(page, f));
  const p = page.properties[filter.property];
  if (filter.rich_text) return plain(p) === filter.rich_text.equals;
  if (filter.url) return p?.url === filter.url.equals;
  throw new Error('unknown filter');
};
const httpError = (status) => Object.assign(new Error(`Notion API failed, ${status}`), { status });
const copy = (x) => JSON.parse(JSON.stringify(x));

export function fakeNotion(pages = []) {
  const n = { pages, writes: [], failNext: [] };
  n.byMedia = (id) => n.pages.find((p) => plain(p.properties['IG Media ID']) === id);
  n.request = async (method, apiPath, body) => {
    if (n.failNext.length) throw httpError(n.failNext.shift());
    if (apiPath.endsWith('/query')) {
      n.onQuery?.();
      return { results: copy(n.pages.filter((p) => matches(p, body.filter))), has_more: false };
    }
    if (method === 'GET') {
      const page = n.pages.find((p) => apiPath.endsWith(p.id));
      n.onGet?.(page);
      return copy(page);
    }
    if (method === 'POST') {
      if (n.rejectMedia && body.properties['IG Media ID']?.rich_text[0].text.content === n.rejectMedia) throw httpError(400);
      const page = { ...card(), properties: readAll(body.properties) };
      n.pages.push(page);
      n.writes.push({ id: page.id, create: body.properties });
      if (n.failAfterCreate) { const status = n.failAfterCreate; n.failAfterCreate = null; throw httpError(status); }
      return copy(page);
    }
    const page = n.pages.find((p) => apiPath.endsWith(p.id));
    Object.assign(page.properties, readAll(body.properties));
    n.writes.push({ id: page.id, patch: body.properties });
    return copy(page);
  };
  return n;
}

export const makePost = (mediaId, extra = {}) => ({
  mediaId, permalink: `https://www.instagram.com/p/x${mediaId}/`, publishedAt: '2030-03-01T12:00:00Z',
  format: 'reel', origin: 'Jorge', caption: `Legenda ${mediaId}`, notionPageId: null, ...extra,
});

export function fakeStore({ posts = [], d7 = {}, removed = [], returned = [] } = {}) {
  const runs = [{ job: 'ig-collect', detail: { inventory: { removed, added: [] } }, startedAt: '2030-03-18T10:00:00.000Z' },
    { job: 'ig-collect', detail: { inventory: { removed: [], added: returned } }, startedAt: '2030-03-19T10:00:00.000Z' }];
  return {
    posts: () => posts,
    snapshots: ({ horizon }) => (horizon !== 'D7' ? [] : posts.filter((p) => d7[p.mediaId])
      .map((p) => ({ ...p, horizon, metrics: d7[p.mediaId], backfilled: false }))),
    runs: () => runs,
    close() {},
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  t('fake card reads back', card({ x: { number: 1 } }).properties.x.number, 1);
  done();
}
