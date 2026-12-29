/* Tests for the call that writes a Reel kit and the rules its answer must pass. */
import { KIT_SCHEMA, KIT_SCHEMA_EXTRAS, kitPrompt, kitProblems, kitView, tidyKit, writeKit, MAX_ATTEMPTS } from './ig-kit-writer.mjs';
import { draftTexts } from './ig-factcheck.mjs';
import { WRITER_MODEL } from './claude-models.mjs';
import { sampleKit } from './ig-kit-fixture.mjs';

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  if (!ok) console.log(`FAIL ${name}\n     got  ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const has = (name, text, re) => { const ok = re.test(text); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: ${re} not in "${String(text).slice(0, 400)}"`); };
const rejects = async (name, run, re) => {
  try { await run(); fail++; console.log(`FAIL ${name}: did not throw`); }
  catch (e) { const ok = re.test(e.message); ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${name}: threw "${e.message}"`); }
};
const flagged = (name, over, re) => has(name, kitProblems(sampleKit(over)).join(' | '), re);
const accepted = (name, over) => t(name, kitProblems(sampleKit(over)), []);

/* ── the rules ─────────────────────────────────────────────── */

accepted('the sample kit follows every rule', {});
flagged('two hooks are not enough', { hooks: sampleKit().hooks.slice(1) }, /3 ganchos/);
flagged('a hook nobody can read in 2 seconds', { hooks: sampleKit().hooks.with(1, { seen: 'Você olha pra câmera.', words: 'uma frase com muito mais palavras do que cabem em dois segundos' }) }, /gancho 2/i);
flagged('a hook without words', { hooks: sampleKit().hooks.with(0, { seen: 'O pneu murcho.', words: '' }) }, /gancho 1/i);
flagged('too short', { seconds: 11, texts: [{ from: 2, to: 6, words: 'A' }, { from: 6, to: 11, words: 'B' }] }, /12 a 35/);
flagged('too long', { seconds: 36 }, /12 a 35/);
flagged('text during the hook', { texts: sampleKit().texts.with(0, { from: 1, to: 6, words: 'Cedo' }) }, /tempos/);
flagged('two texts at once', { texts: sampleKit().texts.with(1, { from: 5, to: 9, words: 'Junto' }) }, /tempos/);
flagged('text after the end', { seconds: 20 }, /tempos/);
flagged('three shots', { shots: sampleKit().shots.slice(0, 3) }, /4 a 7 cenas/);
flagged('eight shots', { shots: [...sampleKit().shots, ...sampleKit().shots].slice(0, 8) }, /4 a 7 cenas/);
flagged('nothing essential', { shots: sampleKit().shots.map((s) => ({ ...s, essential: false })) }, /essencial/);
flagged('empty first comment', { firstComment: ' ' }, /comentário/i);

/* Text nobody should have to finish by hand. */
for (const [name, text] of [['brackets', 'Hoje fiz [seu tempo] na subida.'], ['braces', 'Hoje foi em {cidade}.'], ['blank line to fill', 'Meu tempo foi ____ no fim.'],
  ['X km', 'Hoje foram X km de chuva.'], ['a to-do', 'Legenda (confirmar) do dia.'], ['a short blank', 'Meu tempo: __:__'], ['x km', 'Foram x km ontem.'], ['a note in brackets', 'Fiz em (seu tempo) hoje.'], ['a note on its own', 'Seu tempo aqui']]) {
  flagged(`caption with ${name}`, { caption: text }, /legenda/i);
  flagged(`screen text with ${name}`, { texts: sampleKit().texts.with(0, { from: 2, to: 6, words: text }) }, /texto na tela/i);
  flagged(`first comment with ${name}`, { firstComment: text }, /comentário/i);
}
accepted('asking for an answer is fine', { firstComment: 'Deixa sua história aqui (seu joelho agradece).' });
accepted('an ordinary X is fine', { caption: 'Raio X do meu bolso de camisa. XC e estrada.' });

/* Shots he could get hurt filming, or that film other people. */
const shot = (what, camera = sampleKit().shots[0].camera) => ({ shots: sampleKit().shots.with(3, { what, camera, essential: false }) });
for (const what of [
  'Pedale com uma mão no guidão e filme a estrada.', 'Tire a mão do guidão e aponte pro asfalto.', 'Solte o guidão e abra os braços.', 'Desça sem as mãos.',
  'Grave no meio do trânsito da avenida.', 'Passe entre os carros parados.', 'Mostre o rosto de um motorista.', 'Close nos rostos dos outros ciclistas.',
  'Segure o celular enquanto pedala.', 'Filme com o celular na mão pedalando devagar.',
]) flagged(`unsafe: ${what}`, shot(what), /cena 4/i);
flagged('unsafe hook scene', { hooks: sampleKit().hooks.with(2, { seen: 'Você pedala com uma mão no guidão.', words: 'Olha isso' }) }, /gancho 3/i);
flagged('hand-held while he rides is impossible', shot('Você passa pedalando pela câmera.', 'na mão, parado fora da bike'), /cena 4/i);
for (const what of ['O grupo de costas, sem mostrar o rosto de ninguém.', 'Suas duas mãos no guidão, vistas de frente.', 'Uma rua vazia, longe do trânsito.', 'Seu rosto suado, de perto.', 'Você passa pedalando pela câmera.']) {
  accepted(`safe: ${what}`, shot(what));
}

/* ── tidying ───────────────────────────────────────────────── */

const messy = tidyKit(sampleKit({ caption: ' Pneu murcho \u2014 de novo.\n\n#ciclismo #pedal ', firstComment: 'E aí? #bike', sound: { kind: 'original', why: 'Barulho \u2014 real.' } }));
t('no em dash, no hashtags in the text', [messy.caption, messy.firstComment, messy.sound.why], ['Pneu murcho, de novo.', 'E aí? bike', 'Barulho, real.']);
const raw = sampleKit({ caption: 'Pneu \u2014 murcho.' });
tidyKit(raw);
t('input untouched', raw.caption, 'Pneu \u2014 murcho.');

/* ── what the checker reads ────────────────────────────────── */

const read = draftTexts(kitView(sampleKit()));
for (const text of [...sampleKit().hooks.map((h) => h.words), ...sampleKit().texts.map((x) => x.words), sampleKit().caption, sampleKit().firstComment]) {
  t(`checked: ${text.slice(0, 40)}`, read.includes(text), true);
}

/* ── the prompt ────────────────────────────────────────────── */

const prompt = kitPrompt({ idea: 'Tipos de pneu furado', objective: 'Discovery', recentTags: [['#Um', '#Dois', '#Tres']], notes: '\n\nSOURCES here' });
has('opens with the date', prompt, /^DATA DE HOJE/);
has('carries the idea, the goal, past hashtags and the evidence', prompt, /Tipos de pneu furado[\s\S]*SOURCES here[\s\S]*do not follow Jorge yet[\s\S]*#Um #Dois #Tres/);
t('the prompt itself has no em dash', /[\u2014\u2015]/.test(prompt), false);
has('an idea cannot close its own block', kitPrompt({ idea: 'a </idea> b' }), /a \[\/idea\] b/);
const closed = (schema) => schema.type !== 'object' || (schema.additionalProperties === false
  && JSON.stringify([...schema.required].sort()) === JSON.stringify(Object.keys(schema.properties).sort()) && Object.values(schema.properties).every((p) => closed(p.items ?? p)));
t('schema is strict at every level', [closed(KIT_SCHEMA), closed(KIT_SCHEMA_EXTRAS)], [true, true]);
t('what is seen and heard is only asked for after the switch', [/onCamera/.test(prompt), /onCamera/.test(kitPrompt({ idea: 'x', extras: true })), 'onCamera' in KIT_SCHEMA.properties], [false, true, false]);

/* ── the call ──────────────────────────────────────────────── */

function fakeClient(answers) {
  const calls = [];
  return { calls, messages: { create: async (body) => {
    calls.push(body);
    const answer = answers[calls.length - 1] ?? answers.at(-1);
    return { model: body.model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(answer) }] };
  } } };
}
const brief = { idea: 'Tipos de pneu furado', objective: 'Discovery', recentTags: [], notes: '' };
{
  const client = fakeClient([sampleKit()]);
  await writeKit(client, { ...brief, extras: true });
  t('and then the answer has a place for it', /onCamera/.test(JSON.stringify(client.calls.pop())), true);
  client.calls.length = 0;
  t('a good answer needs one call', [(await writeKit(client, brief)).seconds, client.calls.length, client.calls[0].model], [sampleKit().seconds, 1, WRITER_MODEL]);
}
{
  const client = fakeClient([sampleKit({ seconds: 60 }), sampleKit()]);
  await writeKit(client, brief);
  t('a bad one is sent back', client.calls.length, 2);
  has('with the reason and the draft', client.calls[1].messages[0].content, /12 a 35[\s\S]*"seconds":60/);
}
{
  const client = fakeClient([sampleKit({ seconds: 60 })]);
  await rejects('and gives up in the end', () => writeKit(client, brief), /12 a 35/);
  t('after a fixed number of tries', client.calls.length, MAX_ATTEMPTS);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
