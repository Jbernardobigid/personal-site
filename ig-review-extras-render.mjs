/**
 * ig-review-extras-render.mjs
 * The words for ig-review-extras.mjs in the weekly email. Portuguese and short: a
 * comparison with too few posts becomes a count, and an unread number becomes "n/d".
 */

import { MIN_SAMPLE } from './ig-review-stats.mjs';
import { dayMonth, h, li, num, p, plural } from './ig-review-blocks.mjs';

const ELEMENTS = {
  Face: 'seu rosto', Voice: 'sua voz', 'Real photo or video': 'foto ou vídeo real', 'Named person or group': 'pessoa ou grupo citado',
  'Named event or place': 'evento ou lugar citado', Humor: 'humor', Collaboration: 'colaboração',
};
const KIND_NAMES = { Reel: 'Reels', Estático: 'estáticos' };
const MAX_UNMARKED = 3;

/* ── one line inside "A semana" ────────────────────────────── */

export function kitLines(extras) {
  if (!extras) return [];
  if (!extras.kits) return [li('Kits de Reel: n/d')];
  const { current, previous } = extras.kits;
  if (!current.delivered) return [li('Kits de Reel: nenhum entregue para a semana')];
  const before = previous.delivered ? ` (semana anterior: ${num(previous.posted)} de ${num(previous.delivered)})` : '';
  return [li(`Kits de Reel: ${num(current.posted)} de ${num(current.delivered)} postados${before}`)];
}

/* ── newsletter ────────────────────────────────────────────── */

function signupBlocks(signups, bioTaps) {
  const title = h('Newsletter');
  if (!signups) return [title, p('Inscrições: n/d')];
  const { byPlacement: by, otherTags } = signups;
  const taps = typeof bioTaps === 'number' ? `${plural(bioTaps, 'toque', 'toques')} no link` : 'toques no link: n/d';
  const tags = Object.entries(otherTags).map(([tag, n]) => `${tag} ${num(n)}`).join(', ');
  return [
    title,
    li(`Inscrições confirmadas na semana: ${num(signups.confirmed)}`),
    li(`Pelo link da bio: ${num(by.bio)} (${taps})`),
    li(`Pelos Stories: ${num(by.stories)} (o Instagram não informa os toques)`),
    li(`Por outros links: ${num(by.other)}${tags ? ` (${tags})` : ''}`),
    li(`Origem desconhecida: ${num(by.unknown)}`),
    ...(signups.waiting ? [li(`Pediram e ainda não confirmaram: ${num(signups.waiting)}`)] : []),
    p(`Fora desta conta: ${plural(signups.olderActive, 'pessoa que já estava', 'pessoas que já estavam')} na lista antes da confirmação`
      + `${signups.olderConfirmed ? `, e ${num(signups.olderConfirmed)} com cadastro antigo que ${signups.olderConfirmed === 1 ? 'confirmou' : 'confirmaram'} agora` : ''}.`),
  ];
}

/* ── alerts ────────────────────────────────────────────────── */

const ANSWERS = { done: 'sim', skipped: 'não, você pulou', unknown: 'não marcado no card' };

function alertLine(a) {
  const soFar = a.open ? ' até agora' : '';
  return [
    `“${a.title}”, ${dayMonth(a.day)}: ${num(a.ratio)} vezes o seu normal (mediana de ${num(a.median)} visualizações em ${num(a.baselineCount)} posts).`,
    `Em 48 horas${soFar}: ${plural(a.stories, 'Story', 'Stories')}, ${plural(a.followUps, 'post novo seu', 'posts novos seus')}.`,
    `Comentário fixado: ${ANSWERS[a.pinned]}. Newsletter citada: ${ANSWERS[a.newsletter]}.`,
    `Em 7 dias: ${a.d7 ? `alcance ${num(a.d7.reach)}, visualizações ${num(a.d7.views)}` : 'ainda sem número'}.`,
  ].join(' ');
}

function alertBlocks(alerts) {
  const title = h('Posts em alta');
  if (!alerts) return [title, p('Alertas: n/d')];
  return alerts.length ? [title, ...alerts.map((a) => li(alertLine(a), a.permalink))] : [];
}

/* ── what his posts have in them ───────────────────────────── */

const side = ({ median, n }) => `${num(median)} (${plural(n, 'post', 'posts')})`;

function presenceBlocks(presence) {
  const title = h(`O que aparece nos seus posts${presence?.exploratory === false ? '' : ' (exploratório)'}`);
  if (!presence) return [title, p('Comparação: n/d')];
  const { comparisons, unmarked } = presence;
  const ready = comparisons.filter((c) => c.enough);
  const early = comparisons.filter((c) => !c.enough);
  const more = unmarked.length - MAX_UNMARKED;
  return [
    title,
    ...(comparisons.length ? [] : [p(presence.marked
      ? `Ainda não dá para comparar: ${plural(presence.marked, 'post marcado', 'posts marcados, todos com os mesmos elementos')}.`
      : 'Nenhum post seu marcado ainda.')]),
    ...ready.map((c) => li(`${KIND_NAMES[c.kind]}, ${ELEMENTS[c.name]}: alcance típico ${side(c.withIt)} com, ${side(c.without)} sem`)),
    ...(early.length ? [li(`Menos de ${MIN_SAMPLE} posts de um dos lados, sem comparação: ${early
      .map((c) => `${ELEMENTS[c.name]} em ${KIND_NAMES[c.kind]} (${num(c.withIt.n)} com, ${num(c.without.n)} sem)`).join(', ')}`)] : []),
    ...(comparisons.length ? [p('Só entram posts que você fez ou filmou. Mostra o que anda junto, não a causa.')] : []),
    ...unmarked.slice(0, MAX_UNMARKED).map((x) => li(`Falta marcar Real Elements: “${x.title}”`, x.url, 'abrir card')),
    ...(more > 0 ? [li(`E mais ${plural(more, 'post seu', 'posts seus')} sem marcação`)] : []),
  ];
}

/** Nothing before the switch in ig-extras.mjs. */
export function extraBlocks(extras, account) {
  if (!extras) return [];
  return [
    ...signupBlocks(extras.signups, account?.current?.bioTaps),
    ...alertBlocks(extras.alerts),
    ...presenceBlocks(extras.presence),
  ];
}
