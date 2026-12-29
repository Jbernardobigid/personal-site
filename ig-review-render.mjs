/**
 * ig-review-render.mjs
 * Turns the weekly review numbers into the email (text and HTML from the same blocks,
 * so they cannot drift apart) and into the table Claude is allowed to see. Portuguese,
 * short, one screen.
 */

import { MIN_SAMPLE, WINDOW_WEEKS, compareWords } from './ig-review-stats.mjs';

const OBJECTIVES = { Discovery: 'descoberta', Authority: 'autoridade', Conversion: 'conversão' };
const ORIGINS = { Jorge: 'Seus', Pipeline: 'Automação' };
const JOBS = {
  'generate-carousel': 'posts', 'photo-day': 'post de foto', 'generate-post': 'blog', 'generate-video': 'Reels',
  'generate-linkedin-issue': 'newsletter do LinkedIn', 'prepare-linkedin': 'LinkedIn', 'generate-image': 'imagens',
  'ig-review': 'esta revisão',
};

export const num = (value) => (typeof value === 'number' ? value.toLocaleString('pt-BR', { maximumFractionDigits: 1 }) : 'n/d');
const money = (value) => (typeof value === 'number' ? `US$ ${value.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : 'n/d');
const dayMonth = (day) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;
const plural = (n, one, many) => `${num(n)} ${n === 1 ? one : many}`;
const noDashes = (text) => String(text).replace(/\s*[\u2014\u2015]\s*/g, ', ');

const METRICS = {
  reach: (v) => `alcance ${v}`,
  sharesRate: (v) => `compartilhamentos a cada 100 alcançadas: ${v}`,
  commentsRate: (v) => `comentários a cada 100 alcançadas: ${v}`,
  likesRate: (v) => `curtidas a cada 100 alcançadas: ${v}`,
  follows: (v) => `seguidores ganhos: ${v}`,
  profileActions: (v) => `ações no perfil: ${v}`,
};

const judgedLine = (post) => post.judged
  .map((j) => `${METRICS[j.key](num(j.value))}${j.words ? ` (${j.words})` : ''}`).join('; ');
const postHead = (post) => `${post.format}, ${post.objective ? OBJECTIVES[post.objective] : 'sem rótulo (julgado pelo alcance)'}`;

/* ── blocks ────────────────────────────────────────────────── */

const h = (text) => ({ type: 'h', text });
const sub = (text) => ({ type: 'sub', text });
const p = (text) => ({ type: 'p', text });
const li = (text, link = null) => ({ type: 'li', text, link });

function adviceBlocks(advice) {
  return [
    h('O que fazer'),
    ...advice.recommendations.map((r, i) => p(`${i + 1}. ${r.action} ${r.why}`)),
    ...(advice.note ? [p(advice.note)] : []),
    ...(advice.decision ? [h('Decisão para você'), p(advice.decision)] : []),
  ];
}

function resultBlocks({ results, ranges }) {
  const title = h(`Posts que completaram 7 dias (publicados de ${dayMonth(ranges.cohortFirst)} a ${dayMonth(ranges.cohortLast)})`);
  if (!results.count) {
    return [title, p(results.missing
      ? `${plural(results.missing, 'post', 'posts')} sem número de 7 dias.`
      : 'Nenhum post com número de 7 dias ainda.')];
  }
  const group = (name, posts) => (posts.length
    ? [sub(name), ...posts.map((x) => li(`“${x.title}” (${postHead(x)}): ${judgedLine(x)}`, x.permalink))] : []);
  const ranked = results.top.length > 0;
  return [
    title,
    ...group('Os melhores da semana', results.top),
    ...group('Os últimos da semana', results.bottom),
    ...group(ranked ? 'Os outros' : 'Sem base para dizer quais foram melhores', results.rest),
    ...([...results.top, ...results.bottom, ...results.rest].some((x) => x.objective === 'Conversion')
      ? [p('Ações no perfil incluem o toque no link da bio.')] : []),
    ...(results.missing ? [p(`${plural(results.missing, 'post', 'posts')} sem número de 7 dias.`)] : []),
  ];
}

const sample = (g) => `${plural(g.n, 'post', 'posts')}${g.enough ? '' : ', pouco'}`;
const cell = (g) => `${num(g.median)} (${sample(g)})`;

function joinBy(groups, keyOf, label) {
  const keys = [...new Set(groups.map(keyOf))];
  return keys.map((key) => li(`${key}: ${groups.filter((g) => keyOf(g) === key).map(label).join(' · ')}`));
}

function medianBlocks(tables) {
  return [
    sub('Por formato'),
    ...tables.byFormat.map((g) => li(`${g.key}: ${cell(g)}`)),
    sub('Por tema'),
    ...joinBy(tables.byPillar, (g) => g.key, (g) => `${g.kind} ${cell(g)}`),
    ...(tables.byOrigin.length ? [sub('Seus posts e os da automação'),
      ...joinBy(tables.byOrigin, (g) => g.kind, (g) => `${ORIGINS[g.key]} ${cell(g)}`)] : []),
  ];
}

function typicalBlocks({ medians, life, d7Weeks }) {
  const d7 = medians.byFormat.length
    ? medianBlocks(medians)
    : [p('Ainda não há números de 7 dias.')];
  const old = life ? [h('Números da vida inteira (posts antigos, não são de 7 dias)'), ...medianBlocks(life)] : [];
  const scope = d7Weeks < WINDOW_WEEKS ? `${d7Weeks} de ${WINDOW_WEEKS} semanas com dados` : `${WINDOW_WEEKS} semanas`;
  return [
    h(`Alcance típico em 7 dias (mediana, ${scope})`), ...d7, ...old,
    p(`Mediana é o post do meio. "Pouco" quer dizer menos de ${MIN_SAMPLE} posts: não dá para concluir nada.`),
  ];
}

function accountLines(account) {
  const current = account?.current ?? {};
  const previous = account?.previous ?? {};
  const line = (label, key) => {
    const words = compareWords(current[key], previous[key], 'da semana anterior');
    return li(`${label}: ${num(current[key])}${words ? ` (${words})` : ''}`);
  };
  return [
    line('Alcance da conta', 'reach'), line('Visitas ao perfil', 'profileVisits'), line('Toques no link da bio', 'bioTaps'),
    li(`Seguidores: ${num(current.follows)} novos, ${num(current.unfollows)} saíram`),
  ];
}

function inventoryLine(inventory, ranges) {
  if (!inventory) return 'Publicados, removidos e fora da grade: n/d';
  const partial = inventory.since > ranges.first ? ` (contando desde ${dayMonth(inventory.since)})` : '';
  return `Publicados: ${num(inventory.published)}. Removidos: ${num(inventory.removed)}. Saíram da grade: ${num(inventory.leftGrid)}. No perfil: ${num(inventory.showing)}${partial}`;
}

function costLines(cost) {
  if (!cost) return [li('Custo: n/d')];
  const atLeast = cost.unknown ? 'pelo menos ' : '';
  const jobs = cost.byJob.map((j) => `${JOBS[j.job] ?? j.job} ${money(j.usd)}`).join(', ');
  return [
    li(`Custo: ${cost.total === null ? 'n/d' : atLeast + money(cost.total)}. ${jobs}`),
    li(cost.perPiece === null ? 'Custo por peça publicada: n/d'
      : `Custo por peça publicada: ${atLeast}${money(cost.perPiece)} (${plural(cost.published, 'peça', 'peças')})`),
    ...(cost.unknown ? [li(`${plural(cost.unknown, 'cobrança', 'cobranças')} sem preço conhecido`)] : []),
  ];
}

function weekBlocks(review, account) {
  const { stories, dms, ranges } = review;
  return [
    h('A semana'),
    ...accountLines(account),
    li(`Stories: ${num(stories.count)}. Alcance típico: ${num(stories.medianReach)}${stories.n && stories.n < MIN_SAMPLE ? ' (poucos para concluir)' : ''}`),
    li(dms ? `Pessoas que escreveram: ${num(dms.people)} (${plural(dms.fresh, 'nova', 'novas')})` : 'Pessoas que escreveram: n/d'),
    li(inventoryLine(review.inventory, ranges)),
    ...costLines(review.cost),
  ];
}

/* ── text and HTML ─────────────────────────────────────────── */

const escapeHtml = (text) => String(text)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const safeLink = (link) => (/^https:\/\//i.test(link ?? '') ? link : null);

const STYLE = {
  alert: 'margin:0 0 12px;padding:10px 12px;border-left:4px solid #5e412d;background:#D9D9D9;font-weight:bold',
  title: 'margin:0 0 4px;font-size:20px;color:#5e412d',
  h: 'margin:20px 0 8px;font-size:16px;color:#5e412d',
  sub: 'margin:12px 0 4px;font-weight:bold',
  p: 'margin:4px 0 8px',
  li: 'margin:0 0 8px;overflow-wrap:anywhere',
};
const TEXT = {
  alert: (b) => `ATENÇÃO: ${b.text}`,
  title: (b) => b.text,
  h: (b) => `\n${b.text.toUpperCase()}`,
  sub: (b) => b.text,
  p: (b) => b.text,
  li: (b) => `- ${b.text}${b.link ? `\n  ${b.link}` : ''}`,
};

function htmlBlock(b) {
  const tag = { title: 'h1', h: 'h2' }[b.type] ?? 'div';
  const link = safeLink(b.link);
  const anchor = link ? ` <a href="${escapeHtml(link)}" style="color:#1c314a">ver post</a>` : '';
  return `<${tag} style="${STYLE[b.type]}">${escapeHtml(b.text)}${anchor}</${tag}>`;
}

/**
 * account: { current, previous } window numbers. advice: { recommendations, decision, note }.
 * @returns {{ subject: string, text: string, html: string }}
 */
export function renderEmail(review, { account, advice, problems = [] }) {
  const { ranges, cost } = review;
  const span = `${dayMonth(ranges.first)} a ${dayMonth(ranges.last)}`;
  const blocks = [
    ...(cost?.overCap ? [{ type: 'alert', text: `o custo da semana foi ${money(cost.total)}, acima do limite de ${money(cost.cap)}.` }] : []),
    { type: 'title', text: `Revisão do Instagram, ${span}` },
    ...adviceBlocks(advice),
    ...resultBlocks(review),
    ...weekBlocks(review, account),
    ...typicalBlocks(review),
    ...(problems.length ? [h('Faltou nesta revisão'), ...problems.map((x) => li(x))] : []),
  ].map((b) => ({ ...b, text: noDashes(b.text) }));

  return {
    subject: `Revisão do Instagram, ${span}${cost?.overCap ? ' (custo acima do limite)' : ''}`,
    text: blocks.map((b) => TEXT[b.type](b)).join('\n'),
    html: `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>`
      + `<body style="margin:0;padding:16px;background:#ffffff;color:#000000;font:15px/1.5 Georgia,serif"><div style="max-width:600px;margin:0 auto">`
      + `${blocks.map(htmlBlock).join('')}</div></body></html>`,
  };
}

/* ── the table Claude reads ────────────────────────────────── */

function modelMedians(tables) {
  const value = (g) => (g.enough ? `${num(g.median)} (n=${g.n})` : `poucos posts (n=${g.n}), sem conclusão`);
  return [
    ...tables.byFormat.map((g) => `Formato ${g.key}: ${value(g)}`),
    ...tables.byPillar.map((g) => `Tema ${g.key}, ${g.kind}: ${value(g)}`),
    ...tables.byOrigin.map((g) => `${ORIGINS[g.key]}, ${g.kind}: ${value(g)}`),
  ];
}

/**
 * `text` is all the model gets. `numbersText` is the same without titles and links, so
 * a number that only appears inside a caption cannot back a recommendation. Medians of
 * small groups are left out: the model cannot recommend from what it never saw.
 */
export function modelTable(review, account) {
  const { results, medians, life, ranges } = review;
  const posts = [...results.top, ...results.bottom, ...results.rest]
    .map((x, i) => ({ id: `P${i + 1}`, title: x.title, permalink: x.permalink, post: x }));
  const place = (x) => (results.top.includes(x) ? 'entre os melhores' : results.bottom.includes(x) ? 'entre os piores' : 'outro');
  const facts = [
    ...accountLines(account).map((b) => b.text),
    ...weekBlocks(review, account).slice(1 + accountLines(account).length).map((b) => b.text),
    'Medianas de alcance em 7 dias, últimas 8 semanas:',
    ...modelMedians(medians),
    ...(life ? ['Medianas de alcance da vida inteira (posts antigos, não comparar com 7 dias):', ...modelMedians(life)] : []),
  ];
  const build = (postLine) => [
    `Posts que completaram 7 dias (${dayMonth(ranges.cohortFirst)} a ${dayMonth(ranges.cohortLast)}):`,
    ...posts.map(postLine), ...facts,
  ].join('\n');
  const data = (x) => `${postHead(x.post)}, ${place(x.post)}: ${judgedLine(x.post)}`;
  return {
    posts: posts.map(({ id, title, permalink }) => ({ id, title, permalink })),
    text: noDashes(build((x) => `${x.id} "${x.title}" ${x.permalink ?? ''} ${data(x)}`)),
    numbersText: noDashes(build(data)),
  };
}
