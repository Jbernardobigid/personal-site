/**
 * ig-plan-page.mjs
 * Shows the four-week plan to Jorge: as plain text for the log and as blocks on one
 * Notion page. Both come from the same list of lines, so they cannot disagree.
 *
 * The Notion page belongs to Jorge and may hold his own notes. Only blocks this script
 * wrote are ever deleted: their ids are kept in plan-page.json next to the plan. One he
 * nested notes under stays, because deleting it would delete the notes too.
 */

import fs from 'fs';
import path from 'path';
import { dayOf, mixTargets, shortDate, weekDays } from './ig-plan-build.mjs';
import { saveJson } from './ig-plan-file.mjs';
import { shiftDay } from './ig-account-metrics.mjs';

const KIND = { static: 'Foto', reel: 'Reel' };
const PAGE_NOTE = 'Atualizado sozinho toda semana. O que já estava planejado só muda se a ideia não valer mais. Escreva suas notas fora desta lista, porque ela é substituída.';
const BLOCKS_PER_CALL = 100;   // Notion's limit
const PAUSE_MS = 350;          // Notion allows about 3 calls a second

/* ── the content ───────────────────────────────────────────── */

const title = (text) => ({ type: 'heading_2', text });
const heading = (text) => ({ type: 'heading_3', text });
const item = (text) => ({ type: 'bulleted_list_item', text });

/** Every day the shown weeks should have, with its slot (or null) and idea (or null). */
function daysOf(weeks, ideas) {
  const bank = new Map(ideas.map((i) => [i.id, i]));
  return weeks.flatMap((week) => weekDays(week.start).map((cell) => {
    const slot = week.slots.find((s) => s.day === cell.day && s.kind === cell.kind) ?? null;
    return { ...cell, slot, idea: bank.get(slot?.ideaId) ?? null };
  }));
}

function dayLine({ day, kind, slot, idea }) {
  const start = `${dayOf(day)} · ${KIND[kind]}`;
  if (!slot) return item(`${start} · sem ideia livre no banco`);
  const what = idea ? `${idea.idea} (${idea.id})` : `a ideia ${slot.ideaId} não está mais no banco`;
  return item(`${start} · ${slot.objective} · ${what}`);
}

const plural = (n, one, many) => (n === 1 ? one : many);

function mixLines(days) {
  const targets = Object.entries(mixTargets(days.length))
    .map(([goal, target]) => ({ goal, target, got: days.filter((d) => d.slot?.objective === goal).length }));
  const short = targets.filter((m) => m.got < m.target)
    .map(({ goal, target, got }) => `${plural(target - got, 'Falta 1 ideia', `Faltam ${target - got} ideias`)} de ${goal} para fechar a meta.`);
  const empty = days.filter((d) => !d.slot).map((d) => dayOf(d.day));
  const known = days.filter((d) => d.idea);
  const doubled = known.filter((d, i) => i > 0 && known[i - 1].idea.category === d.idea.category)
    .map((d) => `${dayOf(d.day)} (${d.idea.category})`);
  return [
    ...targets.map(({ goal, target, got }) => `${goal}: ${got} (meta ${target})`),
    ...(short.length ? short : ['A mistura fechou.']),
    ...(empty.length ? [`${empty.length} ${plural(empty.length, 'dia', 'dias')} sem ideia: ${empty.join(', ')}.`] : []),
    ...(doubled.length ? [`Mesma categoria duas vezes seguidas: ${doubled.join(', ')}.`] : []),
  ].map(item);
}

function changeLines(changes, ideas) {
  const name = (id) => { const idea = ideas.find((i) => i.id === id); return idea ? `"${idea.idea}"` : id; };
  return changes.map((c) => item(`${dayOf(c.day)}: saiu ${name(c.from)} (${c.reason}), ${c.to ? `entrou ${name(c.to)}` : 'e não há outra livre'}`));
}

/**
 * The plan for Jorge, in Portuguese.
 * @param {object} plan   as in plan.json
 * @param {object[]} bank the ideas of cycling-topics-bank.json
 * @param {{ from?: string, changes?: object[] }} [options]  `from` hides the week under
 *   way, which would distort the mix; `changes` comes from buildPlan
 * @returns {{ text: string, blocks: object[] }}
 */
export function renderPlan(plan, bank, { from = '', changes = [] } = {}) {
  const weeks = plan.weeks.filter((w) => w.start >= from);
  if (!weeks.length) throw new Error('the plan has no weeks to show');
  const days = daysOf(weeks, bank);
  const sections = [
    ...weeks.map((w) => [heading(`Semana de ${shortDate(w.start)}`), ...days.filter((d) => d.start === w.start).map(dayLine)]),
    [heading('Mistura'), ...mixLines(days)],
    ...(changes.length ? [[heading('Trocas'), ...changeLines(changes, bank)]] : []),
  ];
  const name = title(`Plano do Instagram, de ${shortDate(weeks[0].start)} a ${shortDate(shiftDay(weeks.at(-1).start, 6))}`);
  const plain = (line) => (line.type === 'bulleted_list_item' ? `- ${line.text}` : line.text);
  const lines = [name, { type: 'paragraph', text: PAGE_NOTE }, ...sections.flat()];
  return {
    text: [[name], ...sections].map((s) => s.map(plain).join('\n')).join('\n\n'),
    blocks: lines.map(({ type, text }) => ({ object: 'block', type, [type]: { rich_text: [{ type: 'text', text: { content: text.slice(0, 2000) } }] } })),
  };
}

/* ── the Notion page ───────────────────────────────────────── */

// Without a readable list of its own blocks the script cannot tell them from Jorge's.
function loadOwnBlocks(file, pageId) {
  if (!fs.existsSync(file)) return new Set();
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(state.blockIds)) throw new Error('blockIds is missing');
    return new Set(state.pageId === pageId ? state.blockIds : []);
  } catch (err) {
    throw new Error(`cannot read ${path.basename(file)}: ${err.message}`);
  }
}

async function listChildren(request, pageId) {
  const found = [];
  let cursor = null;
  do {
    const query = `page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`;
    const body = await request('GET', `/blocks/${pageId}/children?${query}`);
    found.push(...body.results);
    cursor = body.has_more ? body.next_cursor : null;
  } while (cursor);
  return found;
}

/**
 * Replaces the plan on the page: adds the new blocks where the old ones are, then deletes
 * the old ones. The ids are saved after every step, so an interrupted run is cleaned up
 * by the next one.
 * @param {{ pageId: string, blocks: object[], stateFile: string,
 *   request: (method: string, path: string, body?: object) => Promise<object>, log?: Function, pauseMs?: number }} input
 */
export async function updatePlanPage({ pageId, blocks, stateFile, request, log = console.log, pauseMs = PAUSE_MS }) {
  const ownIds = loadOwnBlocks(stateFile, pageId);
  const children = await listChildren(request, pageId);
  const before = new Set(children.map((c) => c.id));
  const old = children.filter((c) => ownIds.has(c.id));
  const save = (blockIds) => saveJson(stateFile, { pageId, blockIds });

  let created = [];
  let after = old.at(-1)?.id;
  for (let i = 0; i < blocks.length; i += BLOCKS_PER_CALL) {
    const batch = blocks.slice(i, i + BLOCKS_PER_CALL);
    const body = await request('PATCH', `/blocks/${pageId}/children`, { children: batch, ...(after ? { after } : {}) });
    // With `after`, the answer may also list the blocks that follow: those are not ours.
    const ids = body.results.map((b) => b.id).filter((id) => !before.has(id)).slice(0, batch.length);
    created = [...created, ...ids];
    save([...created, ...old.map((b) => b.id)]);
    if (ids.length !== batch.length) throw new Error(`Notion confirmed ${ids.length} of ${batch.length} new blocks; check the page`);
    after = ids.at(-1);
  }

  const withNotes = old.filter((b) => b.has_children);
  if (withNotes.length) log(`  ${withNotes.length} old line(s) kept on the page: there are notes nested in them`);
  const errors = [];
  const stuck = [];
  for (const { id } of old.filter((b) => !b.has_children)) {
    await new Promise((r) => setTimeout(r, pauseMs));
    try {
      await request('DELETE', `/blocks/${id}`);
    } catch (err) {
      errors.push(err.message);
      stuck.push(id);
    }
  }
  save([...created, ...stuck]);
  if (errors.length) throw new Error(`${errors.length} old line(s) could not be removed (${errors[0]})`);
}
