/**
 * ig-kit-writer.mjs
 * The Claude call that turns one idea into a Reel kit (hooks, on-screen text, shots,
 * caption), and the rules the answer must pass before anyone sees it.
 *
 * Why the rules are code and not only prompt: a schema can fix the shape of an answer but
 * not how many shots it has or whether two texts overlap, and a text with a gap to fill in
 * would be refused when the Reel is published. Shots get a second reading for safety.
 * That reading is a backstop with a short list of phrases. The main guards are the prompt
 * and `camera`, which has no option for holding the phone while riding.
 */

import { writeJson } from './claude-models.mjs';
import { promptDateBlock } from './prompt-date.mjs';
import { ABOUT_JORGE } from './ig-factcheck.mjs';
import { OPTIONS, captionCtaRule, stripHashtags } from './ig-labels.mjs';
import { lintCaption } from './ig-checks.mjs';
import { slugKey } from './topic-rotation.mjs';

export const MAX_ATTEMPTS = 3;
export const HOOK_SECONDS = 2;
const HOOKS = 3;
const SECONDS = { min: 12, max: 35 };
const SHOTS = { min: 4, max: 7 };
const HOOK_WORDS = { ask: 8, max: 10 };
const TEXT_WORDS = 10;

/** How the phone is held. Shown to Jorge as is. */
export const CAMERAS = ['apoiado no chão, num muro ou num tripé', 'preso na bike com suporte', 'na mão, parado fora da bike'];
const IN_HAND = CAMERAS[2];

/* ── the answer ────────────────────────────────────────────── */

const text = (description) => ({ type: 'string', description });
const whole = (description) => ({ type: 'integer', description });
const object = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const list = (items, description) => ({ type: 'array', items, description });

export const KIT_SCHEMA = object({
  seconds: whole(`Total length, ${SECONDS.min} to ${SECONDS.max}`),
  hooks: list(object({
    seen: text('What the camera shows, one sentence'),
    words: text(`The words on screen, at most ${HOOK_WORDS.ask}`),
  }), `${HOOKS} alternative openings for the first ${HOOK_SECONDS} seconds`),
  recommended: { type: 'integer', enum: [1, 2, 3], description: 'Number of the best hook' },
  recommendedWhy: text('Why that one, one short sentence'),
  texts: list(object({ from: whole('Second it appears'), to: whole('Second it leaves'), words: text('The words on screen') }),
    'Everything on screen after the hook, in order'),
  shots: list(object({
    what: text('What to film, one or two short sentences'),
    camera: { type: 'string', enum: CAMERAS, description: 'Where the phone is' },
    essential: { type: 'boolean', description: 'false when the Reel works without it' },
  }), `${SHOTS.min} to ${SHOTS.max} shots`),
  sound: object({ kind: { type: 'string', enum: ['original', 'trending'] }, why: text('One short sentence') }),
  caption: text('The caption, without hashtags'),
  firstComment: text('The first comment, without hashtags or links'),
  hashtags: list({ type: 'string' }, '3 hashtags for the exact subject of this Reel'),
  hookType: { type: 'string', enum: OPTIONS.hook, description: 'What kind of opening the recommended hook is' },
  // "Comment keyword" only works when reply-to-comments.mjs knows the word.
  cta: { type: 'string', enum: OPTIONS.cta.filter((c) => c !== 'Comment keyword'), description: 'What the caption asks for at the end' },
});

const flag = (description) => ({ type: 'boolean', description });
/** With what he plans to show, for the Real Elements field (ig-extras.mjs decides when). */
export const KIT_SCHEMA_EXTRAS = object({
  ...KIT_SCHEMA.properties,
  onCamera: object({
    face: flag('His face is seen'),
    voice: flag('He speaks. false when only the bike or the street is heard'),
    place: flag('A specific place or event is named in a text or in the caption'),
  }),
});

/* ── the prompt ────────────────────────────────────────────── */

const correction = (fixes) => (fixes ? `

YOUR PREVIOUS ANSWER BROKE THESE RULES:
${fixes.problems.map((p) => `- ${p}`).join('\n')}
Return it whole again with only that fixed.
Previous answer:
${JSON.stringify(fixes.kit)}` : '');

export function kitPrompt({ idea, objective = null, recentTags = [], notes = '', fixes = null, extras = false }) {
  return `${promptDateBlock()}

Write a ready-to-record Reel kit for Jorge Bernardo's Instagram. He films alone, with his phone, before, during or after a ride, and edits on the same phone. Every text you write is in Brazilian Portuguese.

ABOUT HIM: ${ABOUT_JORGE}

IDEA, all that is known for this Reel:
<idea>
${idea.replace(/<(\/?)idea>/gi, '[$1idea]')}
</idea>${notes}

THE REEL
- seconds: ${SECONDS.min} to ${SECONDS.max}. Shorter wins when nothing is lost.
- hooks: ${HOOKS} openings for the first ${HOOK_SECONDS} seconds, any of which leads into the same Reel. "seen" is a scene he can film, "words" is the text on it, at most ${HOOK_WORDS.ask} words. They differ in approach (a scene, a number, a joke, a question), not just in wording. Never "Você sabia que...". Say which is best and why.
- texts: from second ${HOOK_SECONDS} to the end, in order, whole seconds, one at a time. One idea per text, at most ${TEXT_WORDS} words, long enough on screen to read. For a list: one item per text, the strongest last. It must make sense with the sound off.
- sound: "original" when his voice, the bike or the street carry it, or when silence works. "trending" only when the Reel needs a song or audio people already know, because then he has to post it from his phone. In doubt, "original".${extras ? `
- onCamera: only describes the Reel you wrote. Do not add a face, a voice or a place just to answer it.` : ''}

THE SHOTS
- ${SHOTS.min} to ${SHOTS.max}, simple, in the order they appear. Together they cover the recommended hook and every text. Mark essential only what the Reel cannot do without.
- He is alone: nobody holds the phone for him. It stands on the ground, on a wall or a tripod, or sits in a mount on the bike. In his hand only when he is off the bike.
- Only things any cyclist has at hand: the bike, tyres, tools, clothes, food, a road, a wall, a café. Speak to him as "você".
- NEVER ask for: a hand off the handlebars, the phone in his hand while riding, filming in or among traffic, stunts, or the face of anyone but him. Others appear from behind or from far away.

CAPTION AND FIRST COMMENT
- caption: 150 to 400 characters, first person, conversational, short paragraphs. It adds something the video does not say. Do not open with "Aprendi", "Acredito que" or "Na minha experiência".
${captionCtaRule({ objective, hasBlogPost: false })}
- firstComment: one short line that starts a conversation or adds a detail, different from the end of the caption.
- hashtags: only in "hashtags". What this Reel is about, nothing generic. Recent posts used these sets, do not repeat one:
${recentTags.map((tags) => `  ${tags.join(' ')}`).join('\n') || '  (none on record)'}

FACTS
- Never invent anything about his life: no ride, race, result, time, distance, place, person, date or thing he owns that is not in the idea. If a line needs one, write another line: the situation any cyclist knows, or "a gente".
- Never leave a gap for him to fill in: no brackets, no "X km", no "seu tempo aqui".
- People, races, records, dates, prices, laws, health and technical claims: only what SOURCES above state. Without sources, make no such claim. No percentages or "9 em cada 10", not even as a joke, unless a source gives them.

NEVER use dashes as punctuation, emojis, motivational clichés, or filler such as "Além disso", "Portanto" and "Vale ressaltar".${correction(fixes)}`;
}

/* ── the rules ─────────────────────────────────────────────── */

/** What the prompt asks for and can be put right without asking again. */
export function tidyKit(raw) {
  const kit = JSON.parse(JSON.stringify(raw), (_, value) => (typeof value === 'string' ? value.replace(/\s*[\u2014\u2015]\s*/g, ', ').trim() : value));
  return { ...kit, caption: stripHashtags(kit.caption), firstComment: stripHashtags(kit.firstComment) };
}

const wordCount = (words) => words.split(/\s+/).filter(Boolean).length;
// "[seu tempo]", "(seu tempo)", "__:__", "X km", or "Seu tempo aqui" as a whole line. Inside a
// sentence that last one is a normal request ("deixa sua história aqui").
const GAP = /\[[^\]]*\]|\{[^}]*\}|_{2,}|\([Ss](?:eu|ua) \p{L}+\)|\b[Xx]{1,2}\s?(?:km|h|min|kg|watts?|anos|metros)\b|^\s*[Ss](?:eu|ua) \p{L}+ aqui[.!]?\s*$/mu;

function textProblems(where, value) {
  if (!value.trim()) return [`${where}: está vazio.`];
  const gap = GAP.exec(value);
  return [
    ...(gap ? [`${where}: tem um espaço para preencher ("${gap[0]}").`] : []),
    ...lintCaption(value).map((f) => `${where}: ${f.message}${f.excerpt ? ` ("${f.excerpt}")` : ''}`),
  ];
}

// Matched against slugKey() of one sentence, so words are joined by hyphens, unaccented.
const W = '(?:[a-z0-9]+-)';
const UNSAFE = [
  ['mão fora do guidão', `uma-mao-(?:so-)?no-guidao|sem-(?:as-)?maos|(?:tir|solt|larg)[a-z]*-${W}{0,2}(?:maos?|guidao)`],
  ['celular na mão pedalando', `segur[a-z]*-o-celular-${W}{0,3}(?:pedal|enquanto)|celular-na-(?:outra-)?mao-${W}{0,3}pedal|pedal[a-z]*-${W}{0,3}(?:segurando-o-celular|(?:com-o-)?celular-na-mao)`],
  ['gravar no trânsito', `(?:no|em)-meio-(?:d[oa]s?|ao)-(?:transito|carros|rua|avenida|pista|estrada)|entre-(?:os-)?(?:carros|veiculos|faixas)`],
  ['rosto de outra pessoa', `rostos?-d[eao]s?-${W}{0,2}(?:motoristas?|outr[oa]s?|desconhecid[oa]s?|estranh[oa]s?|pedestres?|pessoas?|ciclistas?|criancas?)`],
].map(([name, pattern]) => [name, new RegExp(`(?<!\\b(?:sem|nao|nunca|evite)-${W}{0,3})\\b(?:${pattern})`)]);
const HE_RIDES = /\bvoce-(?:passa|pedal|sobe|desce)/;

function sceneProblems(where, scene, camera = null) {
  const sentences = scene.split(/[.!?;\n]+/).map(slugKey).filter(Boolean);
  if (!sentences.length) return [`${where}: falta dizer o que filmar.`];
  const unsafe = UNSAFE.filter(([, pattern]) => sentences.some((s) => pattern.test(s))).map(([name]) => name);
  const impossible = camera === IN_HAND && sentences.some((s) => HE_RIDES.test(s)) ? ['celular na mão pedalando'] : [];
  return [...new Set([...unsafe, ...impossible])].map((name) => `${where}: não pode pedir "${name}".`);
}

function timingProblems({ seconds, texts }) {
  const inOrder = texts.every((x, i) => x.from >= (i ? texts[i - 1].to : HOOK_SECONDS) && x.to > x.from);
  return [
    ...(seconds < SECONDS.min || seconds > SECONDS.max ? [`Duração de ${seconds} s: precisa ter de ${SECONDS.min} a ${SECONDS.max}.`] : []),
    ...(!texts.length ? ['Falta o texto na tela depois do gancho.'] : []),
    ...(texts.length && (!inOrder || texts.at(-1).to > seconds)
      ? [`Os tempos dos textos precisam começar no segundo ${HOOK_SECONDS}, seguir em ordem sem se cruzar e caber em ${seconds} s.`] : []),
  ];
}

/** Everything wrong with a kit, in Portuguese. Empty when it can be used. */
export function kitProblems(kit) {
  const { hooks, texts, shots } = kit;
  return [
    ...(hooks.length !== HOOKS ? [`São ${HOOKS} ganchos, vieram ${hooks.length}.`] : []),
    ...hooks.flatMap(({ seen, words }, i) => [
      ...textProblems(`Gancho ${i + 1}`, words),
      ...(wordCount(words) > HOOK_WORDS.max ? [`Gancho ${i + 1}: palavras demais para ${HOOK_SECONDS} segundos.`] : []),
      ...sceneProblems(`Gancho ${i + 1}`, seen),
    ]),
    ...timingProblems(kit),
    ...texts.flatMap(({ words }, i) => textProblems(`Texto na tela ${i + 1}`, words)),
    ...(shots.length < SHOTS.min || shots.length > SHOTS.max ? [`São de ${SHOTS.min} a ${SHOTS.max} cenas, vieram ${shots.length}.`] : []),
    ...(shots.some((s) => s.essential) ? [] : ['Nenhuma cena está marcada como essencial.']),
    ...shots.flatMap(({ what, camera }, i) => sceneProblems(`Cena ${i + 1}`, what, camera)),
    ...textProblems('Legenda', kit.caption),
    ...textProblems('Primeiro comentário', kit.firstComment),
  ];
}

/* ── for the fact gate ─────────────────────────────────────── */

/** A kit's public text the way ig-factcheck.mjs reads a post. Shots stay out: nobody sees them. */
export const kitView = (kit) => ({
  slides: { slides: [...kit.hooks, ...kit.texts].map(({ words }) => ({ headline: words })) },
  caption: { caption: `${kit.caption}\n\n[first comment] ${kit.firstComment}` },
});

/**
 * One kit that follows the rules. An answer that breaks them goes back with the reasons.
 * @param {{ idea: string, objective?: string|null, recentTags?: string[][], notes?: string }} brief
 *   notes: writerNotes() of the fact gate, the sources and what it rejected
 *   extras: also ask what will be seen and heard in it
 */
export async function writeKit(client, brief) {
  let fixes = null;
  for (let attempt = 1; ; attempt++) {
    const kit = tidyKit(await writeJson(client, {
      label: 'reel kit', schema: brief.extras ? KIT_SCHEMA_EXTRAS : KIT_SCHEMA,
      messages: [{ role: 'user', content: kitPrompt({ ...brief, fixes }) }],
    }));
    const problems = kitProblems(kit);
    if (!problems.length) return kit;
    if (attempt === MAX_ATTEMPTS) throw new Error(`o kit continuou fora das regras em ${MAX_ATTEMPTS} tentativas. ${problems.join(' ')}`);
    fixes = { problems, kit };
  }
}
