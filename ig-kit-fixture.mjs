/**
 * ig-kit-fixture.mjs
 * An invented Reel kit, shared by the kit tests. Not used in production.
 */

import { CAMERAS } from './ig-kit-writer.mjs';

const [FIXED, ON_BIKE, IN_HAND] = CAMERAS;

/** A kit that follows every rule, as Claude returns it, with `over` on top. */
export const sampleKit = (over = {}) => ({
  seconds: 24,
  hooks: [
    { seen: 'Close no pneu murcho encostado no portão, luz da manhã.', words: 'Tipos de pneu furado' },
    { seen: 'Você de capacete, parado, olhando pro pneu sem dizer nada.', words: 'Ele sabia que ia chover.' },
    { seen: 'A câmera de ar esticada na mão, com o furo contra a luz.', words: 'Qual desses já te pegou?' },
  ],
  recommended: 2,
  recommendedWhy: 'A cena já é a piada, e o texto só entrega o culpado.',
  texts: [
    { from: 2, to: 7, words: 'O da garagem: murchou sozinho, de madrugada.' },
    { from: 7, to: 12, words: 'O do km 5: longe demais pra voltar a pé.' },
    { from: 12, to: 18, words: 'O que espera a chuva começar.' },
    { from: 18, to: 24, words: 'Esse tem hora marcada.' },
  ],
  shots: [
    { what: 'Você parado ao lado da bike, olhando pro pneu. Segure 5 segundos sem reagir.', camera: FIXED, essential: true },
    { what: 'Close do pneu murcho no chão da garagem.', camera: IN_HAND, essential: true },
    { what: 'A bike de cabeça pra baixo no acostamento largo, roda de trás fora.', camera: FIXED, essential: true },
    { what: 'Gotas caindo no quadro enquanto a bomba está encaixada.', camera: IN_HAND, essential: true },
    { what: 'A roda girando em rua vazia, vista de baixo.', camera: ON_BIKE, essential: false },
  ],
  sound: { kind: 'original', why: 'O barulho da bomba e da chuva é metade da graça.' },
  caption: 'Pneu furado tem personalidade.\n\nTem o discreto, que murcha de madrugada. Tem o sádico, que espera você ficar longe de casa. E tem o que combina com a chuva antes de sair.\n\nManda pra quem sempre esquece a câmara reserva.',
  firstComment: 'Faltou algum tipo nessa lista?',
  hashtags: ['#PneuFurado', '#HumorDeCiclista', '#CiclismoDeEstrada'],
  hookType: 'Joke',
  cta: 'Share',
  ...over,
});
