/**
 * publish-checks.mjs
 * Connects the rules in ig-checks.mjs to the publisher: gathers what a card must be
 * compared with (posts of the last 90 days, known people and topics) and turns the
 * findings into a verdict. Notion cannot stop someone from approving an incomplete
 * card, so the publisher refuses it and sends it back with the reasons.
 *
 * IG_CHECKS=warn  only logs what it would refuse
 * IG_CHECKS=block refuses the card
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { cardFromNotion, runChecks } from './ig-checks.mjs';
import { ROTATION_DAYS } from './topic-rotation.mjs';

const BANK_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cycling-topics-bank.json');
const MODES = ['warn', 'block'];
// Cards made before labels existed must not bounce. Becomes 'block' once every card
// still in the queue has its labels.
const DEFAULT_MODE = 'warn';

export function checksMode(env = process.env) {
  const mode = env.IG_CHECKS || DEFAULT_MODE;
  if (!MODES.includes(mode)) throw new Error(`IG_CHECKS must be one of ${MODES.join(', ')}, got "${mode}"`);
  return mode;
}

/** People and topics the idea bank knows, to spot repeats in older cards without labels. */
export function bankVocabulary(file = BANK_PATH) {
  const { ideas = [] } = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    knownPeople: [...new Set(ideas.flatMap((i) => i.people ?? []))],
    knownTopics: [...new Set(ideas.map((i) => i.topic).filter(Boolean))],
  };
}

/** Notion filter for the posts a new card is compared with. */
export function recentFilter(now) {
  const since = new Date(now.getTime() - ROTATION_DAYS * 86_400_000).toISOString().slice(0, 10);
  return { and: [
    { property: 'Status', select: { equals: 'Published' } },
    { property: 'Publish Date', date: { on_or_after: since } },
  ] };
}

/**
 * The publisher's `checks` hook.
 * @param {{ queryCards: (filter: object) => Promise<object[]>, mode?: string, now?: () => Date,
 *   vocabulary?: object, log?: (line: string) => void }} deps
 */
export function createChecks({ queryCards, mode = DEFAULT_MODE, now = () => new Date(), vocabulary = bankVocabulary(), log = console.log }) {
  return async ({ page, caption, name }) => {
    const at = now();
    const recentCards = (await queryCards(recentFilter(at))).map(cardFromNotion);
    // The caption that will really go out, which for old cards is not the one on the card.
    const { blocks, warnings } = runChecks({ ...cardFromNotion(page), caption }, { now: at, recentCards, ...vocabulary });
    for (const w of warnings) log(`[aviso] "${name}": ${w.message}${w.excerpt ? ` (${w.excerpt})` : ''}`);
    const reasons = blocks.map((b) => `${b.message}${b.excerpt ? ` (${b.excerpt})` : ''}`);
    if (mode === 'block' && reasons.length) return { ok: false, reasons };
    for (const r of reasons) log(`[seria recusado] "${name}": ${r}`);
    return { ok: true };
  };
}
